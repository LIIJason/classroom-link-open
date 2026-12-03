import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { createContext, runInContext } from 'node:vm';

const require=createRequire(new URL('../student/main.cjs',import.meta.url));
const source=readFileSync(new URL('../student/main.cjs',import.meta.url),'utf8');

function client() {
  let socket;
  const app=new EventEmitter();
  app.commandLine={appendSwitch(){}};
  app.requestSingleInstanceLock=()=>false;
  app.quit=()=>{};
  class Socket extends EventEmitter {
    constructor(){super();socket=this;}
    close(){setImmediate(()=>this.emit('close'));}
  }
  const messages=[];
  const contents={destroyed:false,isDestroyed(){return this.destroyed;},send(channel){
    if(this.destroyed)throw new TypeError('Object has been destroyed');
    messages.push(channel);
  }};
  const context=createContext({
    require:name=>name==='electron'?{app}:name==='ws'?Socket:require(name),
    process:{argv:[]},Buffer,URL,setTimeout,clearTimeout,clearInterval,setImmediate,contents,
  });
  runInContext(source,context);
  runInContext("settings={serverUrl:'https://classroom.example'}; control={webContents:contents,isDestroyed:()=>false}; controlReady=true; connectDevice()",context);
  return {app,contents,socket,messages};
}

test('WebSocket关闭回调在网页已销毁后不会抛出 Object has been destroyed',()=>{
  const {contents,socket,messages}=client();
  contents.destroyed=true;
  assert.doesNotThrow(()=>socket.emit('close'));
  assert.deepEqual(messages,[]);
});

test('自动更新退出时延迟的断线回调不访问已销毁网页，普通断线仍通知网页',async()=>{
  const ordinary=client();
  ordinary.socket.emit('close');
  assert.ok(ordinary.messages.includes('connection-lost'));
  const exiting=client();
  exiting.app.emit('before-quit');
  exiting.contents.destroyed=true;
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(exiting.messages,[]);
});
