import test from 'node:test';
import assert from 'node:assert/strict';
import { visualFingerprints, visualDistance } from './reference-fingerprint.mjs';
import { matchUniqueLibraryFingerprints } from './reference-upload.mjs';

test('真实浏览器将竖图裁成方形缩略图后，整组顺序仍能唯一核对', {timeout:30000}, async()=>{
  const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
  const browser=await playwright.chromium.launch({executablePath:process.env.STARFORGE_TEST_CHROMIUM ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true});
  try {
    const page=await browser.newPage();
    const sources=[1,2,3].map(seed=>{
      let cells=''; let x=seed*7919;
      for(let row=0;row<12;row++)for(let col=0;col<8;col++){
        x=(x*16807)%2147483647;const gray=x%256;
        cells+=`<rect x="${col*50}" y="${row*50}" width="50" height="50" fill="rgb(${gray},${gray},${gray})"/>`;
      }
      return 'data:image/svg+xml;base64,'+Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="600">${cells}</svg>`).toString('base64');
    });
    const thumbnails=await page.evaluate(async sources=>{
      const result=[];
      for(const source of sources){const img=new Image();img.src=source;await img.decode();const canvas=document.createElement('canvas');canvas.width=180;canvas.height=180;
        canvas.getContext('2d').drawImage(img,0,100,400,400,0,0,180,180);result.push(canvas.toDataURL('image/jpeg',0.8));}
      return [result[2],result[0],result[1]];
    },sources);
    const originals=await visualFingerprints(page,sources), cropped=await visualFingerprints(page,sources,{centerCrop:true});
    const cards=await visualFingerprints(page,thumbnails,{centerCrop:true});
    assert.ok(visualDistance(originals[0],cards[1])>8,'uncropped old fingerprint rejects a correct card');
    assert.deepEqual(matchUniqueLibraryFingerprints(cropped,cards,thumbnails,visualDistance,96,80,true),[thumbnails[1],thumbnails[2],thumbnails[0]]);
    assert.equal(matchUniqueLibraryFingerprints(cropped,[cards[1],cards[1],cards[2]],[thumbnails[1],thumbnails[1],thumbnails[2]],visualDistance,96,80,true),undefined,'ambiguous duplicates are not guessed');
  } finally { await browser.close(); }
});
