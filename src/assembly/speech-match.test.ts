import assert from "node:assert/strict";
import { test } from "node:test";
import {matchSpeechCues,type SpeechWord} from "./speech-match.ts";
const word=(text:string,start:number,end:number,probability=.95):SpeechWord=>({text,start,end,probability});
const cue=(id:string,text:string,startMs=0,endMs=3000,kind="dialogue")=>({id,text,startMs,endMs,kind,speaker:"苏昭宁",shotId:"shot",shotCode:"SH001"});
test("uses audible boundaries while retaining author text, identity and character labels",()=>{
  const cues=[cue("a","别怕，我在。"),cue("label","苏昭宁 · 少夫人",100,2100,"character")];
  const result=matchSpeechCues(cues,[word("别怕",.85,1.25),word("我在",1.65,2.2)],5000);
  assert.equal(result.matched,1);assert.equal(result.total,1);
  assert.deepEqual(result.cues[0],{...cues[0],startMs:850,endMs:2200});
  assert.deepEqual(result.cues[1],cues[1]);
});
test("manual splits get separate real word intervals, never duplicate the whole sentence",()=>{
  const result=matchSpeechCues([cue("a","别怕",0,1500),cue("b","我在",1500,3000)],
    [word("别怕",.8,1.3),word("我在",1.6,2.1)],4000);
  assert.equal(result.matched,2);assert.deepEqual(result.cues.map(c=>[c.startMs,c.endMs]),[[800,1300],[1600,2100]]);
});
test("repeated short lines consume different audible words chronologically",()=>{
  const result=matchSpeechCues([cue("a","走",0,1500),cue("b","走",4000,5000)],
    [word("走",.7,1.1),word("走",4.3,4.7)],6000);
  assert.equal(result.matched,2);assert.deepEqual(result.cues.map(c=>c.startMs),[700,4300]);
});
test("silence, weak recognition and different text retain planned times with explicit evidence",()=>{
  for(const words of [[],[word("别怕",.4,.8,.1)],[word("欢迎关注",.4,.8)]]) {
    const original=cue("a","别怕");const result=matchSpeechCues([original],words,4000);
    assert.equal(result.matched,0);assert.deepEqual(result.cues[0],original);assert.ok(result.evidence[0].reason);
  }
});
test("does not invent times inside an indivisible acoustic word or accept nonfinite times",()=>{
  const result=matchSpeechCues([cue("a","别"),cue("b","怕",1500,3000)],
    [word("别怕",.5,1),word("别",NaN,2),word("怕",3,Infinity)],4000);
  assert.equal(result.matched,0);
});
test("tolerates limited recognition typos in long lines but preserves original text",()=>{
  const original=cue("a","这是十年前留下的第一封信",2000,8000);
  const result=matchSpeechCues([original],[word("这是十年前",2.4,3.5),word("留下的",3.6,4.2),word("第一封姓",4.3,5.5)],9000);
  assert.equal(result.matched,1);assert.equal(result.cues[0].text,original.text);assert.equal(result.cues[0].endMs,5500);
});
test("a homophone in the final name does not truncate the actual speech end",()=>{
  const original=cue("a","当夜最先带兵进宫的，就是萧景衡。",35000,38000);
  const text=Array.from("当夜最先带兵进宫的就是萧锦恒");
  const result=matchSpeechCues([original],text.map((t,i)=>word(t,35+i*.2,35+(i+1)*.2)),40000);
  assert.equal(result.matched,1);assert.equal(result.cues[0].endMs,Math.round((35+text.length*.2)*1000));
});


test("accepts same-sounding names without rewriting the author's text",()=>{
  const original=cue("a","活性菌把藻粮稳住了",16000,18000);
  const words=Array.from("霍兴君把藻粮稳住了").map((t,i)=>word(t,16.43+i*.2,16.43+(i+1)*.2,.9));
  const result=matchSpeechCues([original],words,80000);
  assert.equal(result.matched,1);
  assert.equal(result.cues[0].text,original.text);
  assert.equal(result.cues[0].startMs,16430);
});

test("matches short homophone names and near-homophone syllables",()=>{
  const original=cue("a","石砾，让开。",53540,55206);
  const result=matchSpeechCues([original],
    [word("实力",54.06,54.68,.9),word("让开",54.68,55.28,.9)],60000);
  assert.equal(result.matched,1);
  assert.equal(result.cues[0].text,original.text);
  assert.deepEqual([result.cues[0].startMs,result.cues[0].endMs],[54060,55280]);
});

test("a one-character cue is not accepted from a merely near-sounding syllable",()=>{
  const original=cue("a","爹！",10850,11350);
  const result=matchSpeechCues([original],[word("别",10.9,11.04)],20000);
  assert.equal(result.matched,0);
  assert.equal(result.cues[0].startMs,10850);
  assert.equal(result.cues[0].endMs,11350);
  assert.ok(result.evidence[0].reason);
});

test("resolves ASR omissions by suffix or prefix and keeps the spoken time region",()=>{
  const original=cue("a","三颗都拿到了！",51520,52320);
  const result=matchSpeechCues([original],[word("到了",47.29,47.47)],60000);
  assert.equal(result.matched,1);
  assert.equal(result.cues[0].text,original.text);
  assert.ok(result.cues[0].startMs<47290 && result.cues[0].startMs>=46000);
  assert.equal(result.cues[0].endMs,47470);
  assert.deepEqual(result.evidence.filter(item=>!item.matched),[]);
});

test("aligns swapped spoken lines locally instead of letting the previous cue consume the next one",()=>{
  const cues=[cue("duan","段魁，看这边！",14420,15660),
    cue("scrap","废镜片重构，折射角对准他的瞄准器。",15740,18440),
    cue("hold","都压住正面，别让他回头！",18480,20000)];
  const result=matchSpeechCues(cues,[
    word("段葵看这边",13.06,14.4,.8),
    word("都压住正面",14.88,15.74,.9),
    word("费尽片重奏折射调对准她的瞄准器",15.74,18.44,.8),
  ],60000);
  assert.equal(result.matched,3);
  const timed=result.cues.slice().sort((a,b)=>a.startMs-b.startMs);
  assert.deepEqual(timed.map(item=>item.id),["duan","hold","scrap"]);
  assert.deepEqual(timed.map(item=>item.startMs),[13060,14880,15740]);
  assert.deepEqual([timed[0].endMs,timed[2].endMs],[14400,18440]);
  assert.ok(timed[1].endMs>timed[2].startMs);
  assert.deepEqual(timed.map(item=>item.text),[
    "段魁，看这边！","都压住正面，别让他回头！","废镜片重构，折射角对准他的瞄准器。"
  ]);
});

test("keeps a following utterance's words for the following cue",()=>{
  const cues=[cue("thanks","谢谢你的轴承。",63320,65849),cue("done","轴承重构完成。",65889,67125)];
  const result=matchSpeechCues(cues,[
    word("谢谢你的周",63.32,64.18,.9),
    word("周承崇顾完成",67.31,68.35,.7),
  ],80000);
  assert.equal(result.matched,2);
  assert.ok(result.cues[0].endMs>64180 && result.cues[0].endMs<64500);
  assert.deepEqual([result.cues[1].startMs,result.cues[1].endMs],[67310,68350]);
  assert.equal(result.cues[1].text,"轴承重构完成。");
});
