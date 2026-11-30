const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const { JSDOM } = require('jsdom');
const React = require('react');
const { createRoot } = require('react-dom/client');

const dom = new JSDOM('<main id="root"></main>', {url: 'http://localhost/'});
Object.assign(global, {window: dom.window, document: dom.window.document,
  FormData: dom.window.FormData, IS_REACT_ACT_ENVIRONMENT: true});
window.matchMedia = () => ({matches:true, addEventListener(){}, removeEventListener(){}});
const settle = () => new Promise(resolve => setTimeout(resolve, 15));

function compile(path) {
  return ts.transpileModule(fs.readFileSync(path, 'utf8'), {compilerOptions:{
    jsx:ts.JsxEmit.ReactJSX, module:ts.ModuleKind.CommonJS, target:ts.ScriptTarget.ES2022
  }}).outputText;
}

async function mount(t, path, database) {
  const component = {};
  const imports = id => {
    if (id === 'lucide-react') return new Proxy({}, {get: () => () => null});
    if (id === '@/lib/supabase') return {supabase:database};
    if (id === '@/lib/constants') return {DEFAULT_CONTACT_EMAIL:'studio@example.invalid'};
    return require(id);
  };
  new Function('require','exports',compile(path))(imports,component);
  const root = createRoot(document.querySelector('#root'));
  await React.act(async () => {root.render(React.createElement(component.default));});
  t.after(async () => {await React.act(async () => root.unmount());});
}

function backend() {
  const rows = new Map();
  const calls = [];
  const query = {select(){return this}, eq(){return this}, order(){return Promise.resolve({data:[]})},
    maybeSingle(){return Promise.resolve({data:null})}, count:0};
  const db = {
    rows,calls, mode:'ok',
    from(){return {...query, async insert(row){
      calls.push(row);
      if (db.mode === 'refused') return {error:{code:'42501',message:'denied'}};
      if (rows.has(row.submission_token)) return {error:{code:'23505',message:'duplicate key violates unique constraint "inquiries_submission_token_idx"'}};
      rows.set(row.submission_token,row);
      if (db.mode === 'lost') throw Error('lost acknowledgement');
      return {error:null};
    }}},
    functions:{async invoke() {throw Error("Browser must not dispatch email");}},
    channel(){return {on(){return this},subscribe(){return this}}},removeChannel(){}
  };
  return db;
}

function fillForm() {
  const f=document.querySelector('form');
  f.elements.name.value='Local test';
  f.elements.email.value='visitor@example.invalid';
  f.elements.message.value='Private regression test';
  return f;
}
async function submit(form) {
  await React.act(async () => form.requestSubmit());
}
const text = () => document.body.textContent;
for (const mode of ['ok','lost','refused','missing']) {
  test('inquiry form: '+mode, async t => {
    const db=backend();db.mode=mode;
    await mount(t,'app/page.tsx',mode==='missing'?null:db);
    if(mode==='missing'){
      assert.match(text(),/form is temporarily unavailable/i);
      assert.equal(document.querySelector('#contact form'),null);
      assert.ok(document.querySelector('#contact a[href^="mailto:"]'));
      assert.equal(db.calls.length,0);return;
    }
    const form=fillForm();await submit(form);
    if(mode==='lost'||mode==='refused'){
      assert.match(text(),/retry this form/);assert.equal(form.elements.name.value,'Local test');
      db.mode='ok';await submit(form);
      assert.equal(db.calls[0].submission_token,db.calls[1].submission_token);
    }
    assert.equal(db.rows.size,1);
    assert.equal(form.elements.name.value,'');assert.match(text(),/Thanks for submitting/);
  });
}

test('admin form disables access with no configuration',async t=>{
  await mount(t,'admin-console/app/page.tsx',null);
  assert.match(text(),/backend is not configured/);assert.equal(document.querySelector('button').disabled,true);
});

for(const result of ['allowed','denied','rpc-failure','bad-login']){
  test('admin form: '+result,async t=>{
    const db=backend();let notify,signouts=0;
    db.auth={
      onAuthStateChange(fn){notify=fn;fn('INITIAL_SESSION',null);return {data:{subscription:{unsubscribe(){}}}}},
      async signInWithPassword(){
        if(result==='bad-login')return {error:{message:'Invalid credentials'}};
        notify('SIGNED_IN',{user:{id:'local-test'}});return {error:null};
      },
      async signOut(){signouts++;notify('SIGNED_OUT',null)}
    };
    db.rpc=async name=>{assert.equal(name,'is_admin');return {data:result==='allowed',error:result==='rpc-failure'?Error('offline'):null};};
    await mount(t,'admin-console/app/page.tsx',db);
    const form=document.querySelector('form');
    form.querySelector('[type=email]').value='admin@example.invalid';
    form.querySelector('[type=password]').value='test-only';
    await submit(form);await React.act(settle);
    if(result==='allowed'){
      assert.ok(document.querySelector('.admin-shell'));
      await React.act(async()=>notify('SIGNED_OUT',null));assert.equal(document.querySelector('.admin-shell'),null);
    } else {
      assert.equal(document.querySelector('.admin-shell'),null);
      assert.match(text(),/not authorized|Could not verify|Invalid credentials/);
      assert.equal(signouts,result==='bad-login'?0:1);
    }
  });
}

test('empty published collection retains the three studio placeholders under every filter',async t=>{
  await mount(t,'app/page.tsx',backend());
  const works=document.querySelector('#works');
  for(const filter of works.querySelectorAll('.filters button')){
    await React.act(async()=>filter.click());
    assert.equal(works.querySelectorAll('.coming strong').length,3);
    assert.equal(works.querySelector('.coming strong').textContent,'COMING SOON');
    assert.equal(works.querySelectorAll('video').length,0);
  }
});

test('admin inbox distinguishes a failed query from an empty inbox', async t=>{
  const db=backend();
  db.auth={onAuthStateChange(fn){fn('INITIAL_SESSION',{user:{id:'local-admin'}});return {data:{subscription:{unsubscribe(){}}}}}};
  db.rpc=async()=>({data:true});
  const from=db.from.bind(db);
  db.from=table=>{
    const query=from(table);
    if(table==='inquiries')query.order=async()=>({data:null,error:{message:'Read unavailable'}});
    return query;
  };
  await mount(t,'admin-console/app/page.tsx',db);
  await React.act(settle);
  const inbox=Array.from(document.querySelectorAll('button')).find(button=>button.textContent.trim()==='Inquiries');
  assert.ok(inbox);await React.act(async()=>inbox.click());
  assert.match(text(),/Could not load inquiries/);assert.doesNotMatch(text(),/No inquiries received/);
});

test('Netlify build rejects missing form configuration before publishing',()=>{
  const {spawnSync}=require('node:child_process');
  const check=env=>spawnSync(process.execPath,['scripts/check-inquiry-config.cjs'],{env,encoding:'utf8'}).status;
  assert.equal(check({NETLIFY:'true'}),1);
  assert.equal(check({NETLIFY:'true',NEXT_PUBLIC_SUPABASE_URL:'https://your-project.example',NEXT_PUBLIC_SUPABASE_ANON_KEY:'local'}),1);
  assert.equal(check({NETLIFY:'true',NEXT_PUBLIC_SUPABASE_URL:'https://studio.example.invalid',NEXT_PUBLIC_SUPABASE_ANON_KEY:'local'}),0);
  assert.equal(check({}),0);
});
