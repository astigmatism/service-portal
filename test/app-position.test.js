'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const html = fs.readFileSync(path.join(__dirname,'..','index.html'),'utf8');
const start = html.indexOf('/* ---- App panel dragging');
assert.ok(start !== -1, 'app panel dragging marker not found');
const script = html.slice(start,html.indexOf('</script>',start));
/* The sandboxed panel mirrors the real one: 880x600 at the default 24px
   anchor until JS places it. At a 1920x1080 viewport the clamp floor is
   the 24px margin: maxX 1016, maxY 456. */
function boot(stored={},failStorage=false,viewport={w:1920,h:1080}){
  const store = new Map(Object.entries(stored)), events={}, elements=new Map();
  const sandbox={innerWidth:viewport.w,innerHeight:viewport.h,
    localStorage:{getItem(k){if(failStorage)throw Error('blocked');return store.get(k)||null;},
      setItem(k,v){if(failStorage)throw Error('blocked');store.set(k,v);},
      removeItem(k){if(failStorage)throw Error('blocked');store.delete(k);}},
    document:{getElementById(id){if(!elements.has(id))elements.set(id,make(id));return elements.get(id);}},
    addEventListener(n,f){events[n]=f;}};
  sandbox.window=sandbox;
  function make(id){
    const classes=new Set(),capture=new Set(),listeners={},style={};
    return {id,style,listeners,
      classList:{add(...ks){ks.forEach(k=>classes.add(k));},remove(...ks){ks.forEach(k=>classes.delete(k));},
        contains(k){return classes.has(k);},
        toggle(k,v){v?classes.add(k):classes.delete(k);}},
      setAttribute(){},
      addEventListener(n,f){listeners[n]=f;},
      closest(){return null;},
      setPointerCapture(id){capture.add(id);},hasPointerCapture(id){return capture.has(id);},
      releasePointerCapture(id){capture.delete(id);},
      focus(){},
      getBoundingClientRect(){
        const left=parseFloat(style.left),top=parseFloat(style.top);
        return {left:Number.isFinite(left)?left:24,top:Number.isFinite(top)?top:24,
          width:880,height:600};
      }};
  }
  vm.runInNewContext(script,sandbox);
  const app=elements.get('app'),header=elements.get('pageHeader');
  // Events always dispatch through the header's listeners; e.target may be
  // the header itself (background grab) or a stand-in for a header control.
  const fire=(target,event,data={})=>{
    const e={button:0,isPrimary:true,pointerId:1,clientX:0,clientY:0,target,
      preventDefault(){},...data};
    if (header.listeners[event]) header.listeners[event](e);
  };
  return {app,header,store,events,fire,
    drag(x,y){
      fire(header,'pointerdown');
      fire(header,'pointermove',{clientX:x,clientY:y});
      fire(header,'pointerup');
    },
    key(k,shift=false){fire(header,'keydown',{key:k,shiftKey:shift});},
    resize(w,h){sandbox.innerWidth=w;sandbox.innerHeight=h;events.resize();}};
}
const placed=app=>app.classList.contains('is-placed');
test('unplaced by default; dragging the header places and persists the location',()=>{
  const app=boot();
  assert.equal(placed(app.app),false);
  assert.equal(app.app.style.left,'');
  assert.equal(app.app.style.top,'');
  app.drag(120,80);
  assert.equal(placed(app.app),true);
  assert.equal(app.app.style.left,'144px'); // default 24px anchor + delta
  assert.equal(app.app.style.top,'104px');
  assert.deepEqual(JSON.parse(app.store.get('sp-app-position')),{left:144,top:104});
  // The stored location survives a reload.
  const reopened=boot(Object.fromEntries(app.store));
  assert.equal(placed(reopened.app),true);
  assert.equal(reopened.app.style.left,'144px');
  assert.equal(reopened.app.style.top,'104px');
});
test('dragging clamps the panel inside the viewport and stores the clamped spot',()=>{
  const app=boot();
  app.drag(5000,5000);
  assert.equal(app.app.style.left,'1016px'); // 1920 - 880 - 24
  assert.equal(app.app.style.top,'456px'); // 1080 - 600 - 24
  assert.deepEqual(JSON.parse(app.store.get('sp-app-position')),{left:1016,top:456});
  app.drag(-5000,-5000);
  assert.equal(app.app.style.left,'24px');
  assert.equal(app.app.style.top,'24px');
});
test('a saved location is restored, clamped for small viewports without being overwritten',()=>{
  const big=boot({'sp-app-position':'{"left":500,"top":300}'});
  assert.equal(placed(big.app),true);
  assert.equal(big.app.style.left,'500px');
  assert.equal(big.app.style.top,'300px');
  // Same storage, a narrow viewport: the display clamps to the 12px floor
  // (under 600px) while the stored location is untouched.
  const small=boot({'sp-app-position':'{"left":1500,"top":900}'},false,{w:400,h:500});
  assert.equal(small.app.style.left,'12px');
  assert.equal(small.app.style.top,'12px');
  assert.equal(small.store.get('sp-app-position'),'{"left":1500,"top":900}');
});
test('invalid stored locations are ignored',()=>{
  for(const bad of ['{bad','null','"str"','{"left":"x","top":1}','{"left":1}','{"top":2}','[]']){
    const app=boot({'sp-app-position':bad});
    assert.equal(placed(app.app),false,'not placed for '+bad);
    assert.equal(app.app.style.left,'');
  }
});
test('blocked storage degrades without throwing',()=>{
  const app=boot({},true);
  assert.doesNotThrow(()=>{
    app.drag(30,30);
    assert.equal(placed(app.app),true); // placement still works in memory
    app.key('ArrowRight');
    app.key('Home');
    assert.equal(placed(app.app),false);
  });
});
test('pointer presses starting on header controls do not drag the panel',()=>{
  const app=boot();
  const button={closest(){return {};}};
  app.fire(button,'pointerdown');
  app.fire(button,'pointermove',{clientX:200,clientY:200});
  app.fire(button,'pointerup');
  assert.equal(placed(app.app),false);
  // A press on the header background still works afterwards.
  app.drag(10,10);
  assert.equal(placed(app.app),true);
  assert.equal(app.app.style.left,'34px');
});
test('arrow keys move the panel; Home restores the default anchor and clears the key',()=>{
  const app=boot({'sp-app-position':'{"left":100,"top":100}'});
  app.key('ArrowRight');
  assert.equal(app.app.style.left,'124px');
  assert.deepEqual(JSON.parse(app.store.get('sp-app-position')),{left:124,top:100});
  app.key('ArrowDown',true); // Shift: small step
  assert.deepEqual(JSON.parse(app.store.get('sp-app-position')),{left:124,top:105});
  app.key('Home');
  assert.equal(placed(app.app),false);
  assert.equal(app.app.style.left,'');
  assert.equal(app.app.style.top,'');
  assert.equal(app.store.has('sp-app-position'),false);
  // From the default anchor, arrows place the panel again (24 - 24 clamps
  // to the 24px floor).
  app.key('ArrowLeft');
  assert.equal(placed(app.app),true);
  assert.equal(app.app.style.left,'24px');
  assert.deepEqual(JSON.parse(app.store.get('sp-app-position')),{left:24,top:24});
  // A stored location beyond the clamp (e.g. saved in compact view) must
  // not deaden the first presses: arrows move from the displayed position.
  const clamped=boot({'sp-app-position':'{"left":5000,"top":5000}'});
  assert.equal(clamped.app.style.left,'1016px'); // clamped display, stored value kept
  assert.equal(clamped.store.get('sp-app-position'),'{"left":5000,"top":5000}');
  clamped.key('ArrowLeft');
  assert.equal(clamped.app.style.left,'992px'); // 1016 - 24, one live step
  assert.deepEqual(JSON.parse(clamped.store.get('sp-app-position')),{left:992,top:456});
});
test('resize re-clamps the display; a resize mid-drag ends it and stores the interrupted position',()=>{
  const app=boot({'sp-app-position':'{"left":100,"top":100}'});
  app.resize(1200,900); // no drag active: display re-clamps, stored location survives
  assert.equal(app.app.style.left,'100px'); // still within 1200 - 880 - 24 = 296
  assert.equal(app.app.style.top,'100px');
  assert.equal(app.store.get('sp-app-position'),'{"left":100,"top":100}');
  app.fire(app.header,'pointerdown');
  app.fire(app.header,'pointermove',{clientX:50,clientY:50}); // 100 -> 150, fits
  assert.equal(app.app.style.left,'150px');
  app.resize(1400,1000); // mid-drag resize ends the drag
  assert.equal(app.app.classList.contains('is-dragging'),false);
  assert.deepEqual(JSON.parse(app.store.get('sp-app-position')),{left:150,top:150});
  app.fire(app.header,'pointermove',{clientX:300,clientY:300}); // inert now
  assert.deepEqual(JSON.parse(app.store.get('sp-app-position')),{left:150,top:150});
  app.fire(app.header,'pointerup');
});