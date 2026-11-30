const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const source = ts.transpileModule(fs.readFileSync('supabase/functions/deliver-inquiry-copies/index.ts','utf8'),
  {compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
const secret = 'test-not-a-real-secret-0123456789abcdef';
const inquiry = {inquiry_id:'12345678-1234-4234-8234-123456789abc',name:'Teja',email:'visitor@example.invalid',
  phone:null,company:'Test',project_type:'Film',message:'తెలుగు • test',created_at:'2026-11-30'};
function simulate({row=inquiry, provider=200, oauth=200}={}) {
  let handler;
  const sends=[],finalized=[],requests=[];
  const cfg={INQUIRY_WORKER_SECRET:secret,SUPABASE_URL:'https://supabase.example.invalid',
    SUPABASE_SERVICE_ROLE_KEY:'test',GMAIL_CLIENT_ID:'test',GMAIL_CLIENT_SECRET:'test',
    GMAIL_REFRESH_TOKEN:'test',GMAIL_SENDER_EMAIL:'sender@example.invalid',INQUIRY_TO_EMAIL:'studio@example.invalid'};
  const fakeFetch=async(input,init)=>{
    const url=String(input);requests.push(url);
    if(url==='https://oauth2.googleapis.com/token') return Response.json({access_token:'fake'}, {status:oauth});
    if(url.endsWith('/claim_inquiry_email_copies')) return Response.json(row?[row]:[]);
    if(url.endsWith('/finish_inquiry_email_copy')){
      finalized.push(JSON.parse(init.body));return Response.json(true);
    }
    assert.equal(url,'https://gmail.googleapis.com/gmail/v1/users/me/messages/send');
    const {raw}=JSON.parse(init.body);
    sends.push(Buffer.from(raw,'base64url').toString());
    if(provider==='timeout') throw Error('simulated connection failure');
    return new Response(null,{status:provider});
  };
  vm.runInNewContext(source,{Deno:{serve(f){handler=f},env:{get:k=>cfg[k]}}, crypto,TextEncoder,fetch:fakeFetch,
    Request,Response,URL,URLSearchParams,AbortSignal,btoa,console:{error(){}}});
  const invoke=(value=secret,body={})=>handler(new Request('https://example.invalid/',{
    method:'POST',headers:{'x-inquiry-worker-secret':value},body:JSON.stringify(body)}));
  return {invoke,sends,finalized,requests};
}

test('a public caller cannot run the mail worker',async()=>{
  const x=simulate();
  assert.equal((await x.invoke('not-authorized')).status,401);
  assert.equal(x.requests.length,0);
});
test('one full UTF-8 copy goes only to the fixed studio inbox',async()=>{
  const x=simulate();
  assert.equal((await x.invoke(secret,{to:'ignored@example.invalid'})).status,200);
  assert.equal(x.sends.length,1);
  const [headers,encodedBody]=x.sends[0].split('\r\n\r\n');
  assert.match(headers,/^To: studio@example.invalid$/m);
  assert.match(headers,/^Reply-To: visitor@example.invalid$/m);
  assert.doesNotMatch(headers,/ignored@example.invalid/);
  assert.match(Buffer.from(encodedBody,'base64').toString(),/తెలుగు • test/);
  assert.deepEqual(x.finalized,[{p_id:inquiry.inquiry_id,p_outcome:'sent'}]);
});
test('visitor cannot inject mail headers',async()=>{
  const x=simulate({row:{...inquiry,email:'visitor@example.invalid\r\nBcc: other@example.invalid'}});
  assert.equal((await x.invoke()).status,200);
  const [headers]=x.sends[0].split('\r\n\r\n');
  assert.doesNotMatch(headers,/Reply-To:|Bcc:/i);
});
test('no claim if Gmail authorization fails',async()=>{
  const x=simulate({oauth:401});
  assert.equal((await x.invoke()).status,502);
  assert.equal(x.requests.length,1);
});
for(const [provider,result] of [[429,'retry'],[400,'failed'],[500,'uncertain'],['timeout','uncertain']]){
  test('safe outcome for Gmail '+provider,async()=>{
    const x=simulate({provider});
    assert.equal((await x.invoke()).status,200);
    assert.equal(x.finalized[0].p_outcome,result);
  });
}
