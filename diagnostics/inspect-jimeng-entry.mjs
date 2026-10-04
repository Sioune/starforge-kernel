import {writeFileSync} from 'node:fs';
const {default:playwright}=await import('file:///C:/Users/%E8%B5%B5%E5%85%83%E7%AB%A0/node_modules/playwright-core/index.js');
const results=[];
for(const port of [9222,9223]) {
 const browser=await playwright.chromium.connectOverCDP(`http://127.0.0.1:${port}`);
 try {
  const page=browser.contexts().flatMap(c=>c.pages()).find(p=>p.url().startsWith('https://jimeng.jianying.com/'));
  const exact=page.getByText('创作',{exact:true}).and(page.locator(':visible'));
  results.push({port,url:page.url(),exactCount:await exact.count(),
   matches:await exact.evaluateAll(elements=>elements.map(e=>({tag:e.tagName,cls:e.className,html:e.outerHTML.slice(0,1200)}))),
   navigation:await page.locator('button[class*="navigation-item-"]').evaluateAll(elements=>elements.map(e=>({text:e.textContent,cls:e.className,rect:{width:e.getBoundingClientRect().width,height:e.getBoundingClientRect().height}}))),
   dialogs:await page.locator('[role="dialog"]:visible').allTextContents()});
 } finally {await browser.close();}
}
writeFileSync(new URL('./jimeng-entry-observation.json',import.meta.url),JSON.stringify(results,null,2));
console.log(JSON.stringify(results));
