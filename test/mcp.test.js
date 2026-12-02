import test from 'node:test';
import assert from 'node:assert/strict';
import worker, { handleMcp } from '../src/index.js';

function env(rows = [], admin = false) {
  const calls = [];
  return {
    calls,
    AUTH_SERVICE: {
      async fetch(request) {
        assert.equal(new URL(request.url).pathname, '/api/me');
        return Response.json(admin ? {isAdmin:true,userType:'admin'} : {isAdmin:false,userType:'standard'});
      }
    },
    FEEDBACK_STORE: {
      idFromName(name) { assert.equal(name, 'global'); return 'global-id'; },
      get(id) {
        assert.equal(id, 'global-id');
        return {
          async fetch(url, init) {
            assert.ok(['https://feedback-store.internal/list-new','https://feedback-store.internal/list-filtered','https://feedback-store.internal/lookup','https://feedback-store.internal/update'].includes(url));
            assert.equal(init.method, 'POST');
            const { offset, limit, status, id } = JSON.parse(init.body);
            if (new URL(url).pathname === '/lookup') {
              const code = JSON.parse(init.body).short_id;
              calls.push({ route: '/lookup', code });
              const row = rows.find(row=>row.short_id===code);
              return Response.json({ item: row ?? null });
            }
            if (new URL(url).pathname === '/update') {
              calls.push({ route:'/update', id, status });
              return Response.json(rows.some(row=>row.id===id) ? { ok:true } : { error:'Not found' }, { status:rows.some(row=>row.id===id)?200:404 });
            }
            calls.push({ offset, limit, route: new URL(url).pathname, status });
            const filtered = new URL(url).pathname === '/list-new' ? rows.filter(row => row.status === 'Inbox') : status === 'all' ? rows : rows.filter(row => row.status === status);
            const items = filtered.slice(offset, offset + limit);
            return Response.json({ items, total: filtered.length });
          }
        };
      }
    }
  };
}
function request(method, params, id = 1) {
  return new Request('https://mcp.shauryaswebsites.com/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
  });
}
test('health endpoint', async () => {
  const response = await worker.fetch(new Request('https://mcp.shauryaswebsites.com/health'), env());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});
test('MCP initialize and tool listing', async () => {
  const e = env();
  const initialized = await (await handleMcp(request('initialize', {}),e)).json();
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  const listing = await (await handleMcp(request('tools/list', {}),e)).json();
  assert.deepEqual(listing.result.tools.map(t=>t.name), ['triage_all_new_feedback','list_feedback','get_feedback_by_reference','update_feedback_status']);
  assert.equal(listing.result.tools[0].annotations.readOnlyHint, true);
});
test('triage reads Inbox without exposing emails, across multiple pages', async () => {
  const rows = Array.from({length: 205},(_,i)=>({
    id: 'id-'+i,message:'Issue '+i,site:'feedback.shauryaswebsites.com',
    status:'Inbox',created_at:'2026-11-16T00:00:00Z',updated_at:'2026-11-16T00:00:00Z',
    email:'private@example.com'
  }));
  const e = env(rows);
  const response = await handleMcp(request('tools/call', {name:'triage_all_new_feedback',arguments:{}}),e);
  assert.equal(response.status, 200);
  const payload = JSON.parse((await response.json()).result.content[0].text);
  assert.equal(payload.total, 205);
  assert.equal(payload.count, 205);
  assert.equal(payload.truncated, false);
  assert.equal(payload.items.length, 205);
  assert.equal(JSON.stringify(payload).includes('private@example.com'), false);
  assert.deepEqual(e.calls.map(c=>c.offset),[0,200]);
});
test('large queues report explicit truncation', async () => {
  const rows=Array.from({length:2001},(_,i)=>({id:String(i),message:'Report',site:'site',status:'Inbox'}));
  const result=await (await handleMcp(request('tools/call',{name:'triage_all_new_feedback',arguments:{}}),env(rows))).json();
  const payload=JSON.parse(result.result.content[0].text);
  assert.equal(payload.count,2000);
  assert.equal(payload.total,2001);
  assert.equal(payload.truncated,true);
});
test('list_feedback retrieves production and all statuses without emails', async () => {
  const rows = [
    {id:'prod-1',message:'Released',status:'Done',site:'gerry.shauryaswebsites.com',email:'private@example.com'},
    {id:'new-1',message:'New',status:'Inbox',site:'soccermanager.shauryaswebsites.com',email:'other@example.com'},
    {id:'backlog-1',message:'Later',status:'Planned',site:'gerry.shauryaswebsites.com',email:'third@example.com'}
  ];
  const e = env(rows);
  const production = await (await handleMcp(request('tools/call',{name:'list_feedback',arguments:{status:'Done'}}),e)).json();
  const p = JSON.parse(production.result.content[0].text);
  assert.equal(p.status_filter,'Done');
  assert.equal(p.total,1);
  assert.deepEqual(p.items.map(i=>i.id),['prod-1']);
  assert.equal(JSON.stringify(p).includes('@example.com'),false);
  const all = await (await handleMcp(request('tools/call',{name:'list_feedback',arguments:{}}),e)).json();
  const a = JSON.parse(all.result.content[0].text);
  assert.equal(a.total,3);
  assert.equal(a.status_filter,'all');
  assert.equal(a.items.length,3);
  assert.equal(JSON.stringify(a).includes('@example.com'),false);
  assert.deepEqual(e.calls.filter(c=>c.route==='/list-filtered').map(c=>c.status),['Done','all']);
});
test('short Feedback ticket reference resolves exactly one ticket without exposing email', async () => {
  const e=env([{ id:'3d7dc55b-4a2b-4d24-b2bf-b9d4e134abb2',short_id:'ab12',
    message:'Fix Conquest army names',site:'conquest.shauryaswebsites.com',status:'Inbox',
    email:'private@example.com',created_at:'2026-12-02T12:00:00Z',updated_at:'2026-12-02T12:00:00Z' }]);
  for(const reference of ['feedback#ab12','AB12','FEEDBACK#AB12']) {
    const result=await (await handleMcp(request('tools/call',{name:'get_feedback_by_reference',arguments:{reference}}),e)).json();
    assert.equal(result.result.isError,false);
    const payload=JSON.parse(result.result.content[0].text);
    assert.equal(payload.found,true);
    assert.equal(payload.reference,'feedback#ab12');
    assert.equal(payload.item.short_id,'ab12');
    assert.equal(JSON.stringify(payload).includes('private@example.com'),false);
  }
  const missing=await (await handleMcp(request('tools/call',{name:'get_feedback_by_reference',arguments:{reference:'feedback#zzzz'}}),e)).json();
  assert.equal(JSON.parse(missing.result.content[0].text).found,false);
  for(const args of [{reference:'a'}, {reference:'feedback#../user'}, {reference:'ab12',email:true},{id:'ab12'}]) {
    const resp=await (await handleMcp(request('tools/call',{name:'get_feedback_by_reference',arguments:args}),e)).json();
    assert.equal(resp.error.code,-32602);
  }
  assert.deepEqual(e.calls.filter(x=>x.route==='/lookup').map(x=>x.code),['ab12','ab12','ab12','zzzz']);
});
test('list_feedback rejects invalid status and unexpected arguments', async () => {
  const e=env();
  for (const args of [{status:'Available in Production'},{status:'Invalid'},{admin:true},{status:42}]) {
    const res=await (await handleMcp(request('tools/call',{name:'list_feedback',arguments:args}),e)).json();
    assert.equal(res.error.code,-32602);
  }
  assert.equal(e.calls.length,0);
});
test('write tool is discoverable but denied without authenticated admin session',async () => {
  const e=env([{id:'123e4567-e89b-12d3-a456-426614174000',status:'Inbox'}]);
  const listing=await (await handleMcp(request('tools/list', {}),e)).json();
  assert.deepEqual(listing.result.tools.map(t=>t.name),['triage_all_new_feedback','list_feedback','get_feedback_by_reference','update_feedback_status']);
  assert.equal(listing.result.tools[3].annotations.readOnlyHint,false);
  const response=await (await handleMcp(request('tools/call',{name:'update_feedback_status',arguments:{id:'123e4567-e89b-12d3-a456-426614174000',status:'Done'}}),e)).json();
  assert.equal(response.result.isError,true);
  assert.match(response.result.content[0].text,/Administrator session required/);
  assert.equal(e.calls.length,0);
});
test('write tool rejects regular accounts and invalid IDs/statuses',async () => {
  const id='123e4567-e89b-12d3-a456-426614174000';
  const e=env([{id,status:'Inbox'}]);
  const invalid=await (await handleMcp(request('tools/call',{name:'update_feedback_status',arguments:{id,status:'Shipped'}}),e)).json();
  assert.equal(invalid.error.code,-32602);
  const req=request('tools/call',{name:'update_feedback_status',arguments:{id,status:'Done'}});
  req.headers.set('cookie','session=mock');
  const regular=await (await handleMcp(req,e)).json();
  assert.equal(regular.result.isError,true);
  assert.match(regular.result.content[0].text,/Administrator access required/);
  assert.equal(e.calls.length,0);
});
test('admin session may move exactly one existing card',async () => {
  const id='123e4567-e89b-12d3-a456-426614174000';
  const e=env([{id,status:'Inbox'}],true);
  const req=request('tools/call',{name:'update_feedback_status',arguments:{id,status:'Done'}});
  req.headers.set('cookie','session=mock');
  const response=await (await handleMcp(req,e)).json();
  assert.equal(response.result.isError,false);
  const payload=JSON.parse(response.result.content[0].text);
  assert.deepEqual({ok:payload.ok,id:payload.id,status:payload.status},{ok:true,id,status:'Done'});
  assert.deepEqual(e.calls.filter(c=>c.route==='/update').map(c=>({id:c.id,status:c.status})),[{id,status:'Done'}]);
});
test('write scope is only status of one existing Feedback card', async () => {
  const id='123e4567-e89b-12d3-a456-426614174000';
  const e=env([{id,status:'Inbox',message:'Original'}],true);
  const forbidden=[
    {id,status:'Done',message:'Altered'},
    {id,status:'Done',email:'leak@example.com'},
    {id,status:'Done',site:'other'},
    {id,status:'Done',action:'delete'},
    {id,status:'Done',resource:'users'},
    {id,status:'Done',target:'https://other.example'},
    {id,status:'Done',updated_at:'2020-01-01'},
    {id,status:'Done',create:true},
    {id,status:'Done',admin:true},
    {id,status:'Done',url:'https://auth.shauryaswebsites.com'},
    {id,status:'Done',otherApp:'soccer-manager'},
    {id:'../../users',status:'Done'},
    {id,status:'Archived'}
  ];
  for (const args of forbidden) {
    const req=request('tools/call',{name:'update_feedback_status',arguments:args});
    req.headers.set('cookie','session=mock');
    const result=await (await handleMcp(req,e)).json();
    assert.equal(result.error?.code,-32602,JSON.stringify(args));
  }
  assert.deepEqual(e.calls,[]);
  const req=request('tools/call',{name:'update_feedback_status',arguments:{id:'123e4567-e89b-12d3-a456-426614174001',status:'Done'}});
  req.headers.set('cookie','session=mock');
  const missing=await (await handleMcp(req,e)).json();
  assert.equal(missing.result.isError,true);
  assert.match(missing.result.content[0].text,/not found/i);
  assert.deepEqual(e.calls.filter(c=>c.route==='/update').map(c=>Object.keys(c).sort()),[['id','route','status']]);
});
test('write-only requests cannot invoke arbitrary tools or HTTP routes', async () => {
  const e=env([],true);
  const req=request('tools/call',{name:'delete_feedback',arguments:{id:'123e4567-e89b-12d3-a456-426614174000'}});
  req.headers.set('cookie','session=mock');
  const result=await (await handleMcp(req,e)).json();
  assert.equal(result.error.code,-32602);
  const http=await worker.fetch(new Request('https://mcp.shauryaswebsites.com/api/feedback/123e4567-e89b-12d3-a456-426614174000',{method:'PATCH'}),e);
  assert.equal(http.status,404);
  assert.deepEqual(e.calls,[]);
});
test('invalid tool, arguments and cross-site origins are rejected', async () => {
  const e=env();
  const unknown=await (await handleMcp(request('tools/call',{name:'delete_all_feedback'}),e)).json();
  assert.equal(unknown.error.code,-32602);
  const argumentsError=await (await handleMcp(request('tools/call',{name:'triage_all_new_feedback',arguments:{admin:true}}),e)).json();
  assert.equal(argumentsError.error.code,-32602);
  const crossOrigin=new Request('https://mcp.shauryaswebsites.com/mcp',{
    method:'POST',headers:{'content-type':'application/json',Origin:'https://evil.example'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})
  });
  assert.equal((await handleMcp(crossOrigin,e)).status,403);
});
test('notifications are accepted without an RPC result', async()=>{
  const req=new Request('https://mcp.shauryaswebsites.com/mcp',{
    method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})
  });
  assert.equal((await handleMcp(req,env())).status,202);
});
