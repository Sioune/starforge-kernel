/** Match saved dialogue to audible words; never replace the author's text. */
export type SpeechWord = { text: string; start: number; end: number; probability: number };
export type TimedCue = { id: string; kind: string; text: string; startMs: number; endMs: number };
export type CueAlignment = { cueId: string; matched: boolean; confidence: number; startMs?: number; endMs?: number; reason?: string };
export const SPEECH_ALIGNMENT_VERSION = "speech-words-v1";
export function speechText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export function matchSpeechCues<T extends TimedCue>(cues: T[], words: SpeechWord[], durationMs: number) {
  // Whisper's Chinese words can contain several characters. Preserve their common
  // acoustic boundary rather than inventing evenly divided character timings.
  const chars = words.filter(w => Number.isFinite(w.start) && Number.isFinite(w.end) && Number.isFinite(w.probability)
    && w.probability>=0 && w.probability<=1
    && w.start >= 0 && w.end > w.start && w.end * 1000 <= durationMs + 250)
    .flatMap((w, word) => Array.from(speechText(w.text)).map(char => ({ char, word,
      startMs: Math.round(w.start * 1000), endMs: Math.min(durationMs, Math.round(w.end * 1000)), probability: w.probability })));
  const aligned = new Map<string, T>();
  const evidence: CueAlignment[] = [];
  let consumed = 0;
  for (const cue of cues.filter(c => c.kind !== "character").slice().sort((a,b) => a.startMs-b.startMs)) {
    const needle = Array.from(speechText(cue.text));
    const possible = chars.map((c,i) => ({ ...c, index:i })).filter(c => c.index >= consumed
      && c.endMs >= cue.startMs - 12000 && c.startMs <= cue.endMs + 12000);
    if (!needle.length || !possible.length) {
      evidence.push({cueId:cue.id, matched:false, confidence:0, reason:"附近未识别到可匹配语音，保留原时间"}); continue;
    }
    // Semi-global edit distance: free transcript prefix, then match the whole cue.
    const n=needle.length, m=possible.length;
    const rows=Array.from({length:n+1},()=>new Uint16Array(m+1));
    for(let i=1;i<=n;i++) rows[i][0]=i;
    for(let i=1;i<=n;i++) for(let j=1;j<=m;j++)
      rows[i][j]=Math.min(rows[i-1][j]+1,rows[i][j-1]+1,rows[i-1][j-1]+(needle[i-1]===possible[j-1].char?0:1));
    const candidates: Array<{start:number;end:number;confidence:number;score:number}> = [];
    for(let end=1;end<=m;end++) {
      const maxEdits = Math.max(0, Math.floor(n*.34));
      if(rows[n][end] > maxEdits) continue;
      let i=n,j=end;
      while(i>0 && j>0) {
        const penalty=needle[i-1]===possible[j-1].char?0:1;
        if(rows[i][j]===rows[i-1][j-1]+penalty){i--;j--;}
        else if(rows[i][j]===rows[i-1][j]+1)i--;
        else j--;
      }
      if(i!==0 || j===end)continue;
      const confidence=1-rows[n][end]/Math.max(n,end-j);
      const acoustic=possible.slice(j,end).reduce((s,c)=>s+c.probability,0)/(end-j);
      // Short lines stay exact; longer lines allow up to roughly one third
      // of characters to differ. ASR routinely returns same-sounding names
      // and rare nouns (e.g. 活性菌→霍兴君) whose pinyin is right but whose
      // glyphs differ; refusing those leaves a correct spoken line unaligned.
      if(confidence<(n<=4?1:.65) || acoustic<.45)continue;
      // Do not split an acoustic word shared by adjacent manually split cues.
      if(j>0 && possible[j-1].word===possible[j].word)continue;
      if(end<m && possible[end-1].word===possible[end].word)continue;
      // Equal edit costs must not prefer deleting the last spoken name over
      // recognizing a same-length homophone. Keep the full acoustic phrase.
      candidates.push({start:j,end,confidence,score:confidence*100-Math.abs(n-(end-j))*.5
        -Math.abs(possible[j].startMs-cue.startMs)/1000});
    }
    candidates.sort((a,b)=>b.score-a.score);
    const best=candidates[0];
    if(!best) {evidence.push({cueId:cue.id,matched:false,confidence:0,reason:"语音与字幕文字匹配不足，保留原时间"});continue;}
    const first=possible[best.start],last=possible[best.end-1];
    if(last.endMs-first.startMs<100) {evidence.push({cueId:cue.id,matched:false,confidence:best.confidence,reason:"语音区间过短，保留原时间"});continue;}
    aligned.set(cue.id,{...cue,startMs:first.startMs,endMs:last.endMs});
    consumed=last.index+1;
    evidence.push({cueId:cue.id,matched:true,confidence:best.confidence,startMs:first.startMs,endMs:last.endMs});
  }
  return {cues:cues.map(c=>aligned.get(c.id)??{...c}),evidence,matched:evidence.filter(e=>e.matched).length,total:evidence.length};
}
