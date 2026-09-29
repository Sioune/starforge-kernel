# 片头片尾无字装饰底纹 v2

2026-09-29：使用内置 imagegen（非 CLI）一次性生成，按用户“科幻 / 古风不要商务、贴近获选样稿”的反馈制作。保存在项目内，随代码发行；运行时只用本地 FFmpeg，不再调用生图模型。

- `scifi-atmosphere-v2.png`：无字深空光弧纹理。无人物、飞船、建筑或剧情道具。
- `ancient-ink-v2.png`：无字青墨流金纹理。无人物、宫殿、凤冠或剧情道具。

仅用于图形分隔，不替代回顾 / 预告的对应剧集素材。文字由实际字体图层生成，没有从 AI 效果稿裁取文字。

## 最终生成提示词

### 科幻

Use case: stylized-concept. Asset type: production-ready reusable TEXTLESS sci-fi film transition background, portrait 3:4. Mature cinematic science fiction, luminous dimensional dark midnight navy, silver and restrained ice-blue. Make an abstract immense curved atmospheric light rim sweeping from upper-right to lower-left, richly layered deep-space dust and sparse pinprick stars, optical bloom and nuanced film grain. Dim empty center band across x=12%-88%, y=36%-62% reserved for Chinese title rendered later by code. Strong contrast, purposeful asymmetry, beautiful cinematic depth, not flat gradients, not an office slide. The background is only a graphic atmospheric motif, not a story illustration: NO spaceships, buildings, cities, recognizable planets, people, props, no HUD, no charts, no straight underline, no logos or watermarks, absolutely NO TEXT or lettering. Full bleed single image, not a collage. It should feel like the cinematic silver-on-dark sci-fi middle panel in the prior approved design, without its story scenery or typography.

### 古风

Use case: stylized-concept. Asset type: production-ready TEXTLESS cinematic Chinese ancient-drama transition background, single full bleed portrait 3:4. Mature poetic Chinese ink and antique mineral-gold design, a richly textured charcoal/deep jade silk-xuan surface. Layered irregular ink washes along edges, with fine hand-drawn flowing gold pigment river-like currents sweeping diagonally and scattered tiny mineral-gold flecks. A misty diffuse jade-ivory opening near center surrounded by dark smoky ink; center x=12%-88%, y=35%-65% remains quiet deep dark jade negative space for large calligraphic Chinese title added later by code. Asymmetric painterly brush edges, tangible grain, refined moody depth, elegant historical film opening credits feeling. NOT a business presentation, NOT a cute cartoon, NOT a gold wedding card. No geometric divider rules or frames. No people, palace, scenery, dragons, flowers, weapons, crowns, furniture, story props. This is a purely abstract graphic ornament, never a story scene. NO TEXT, no calligraphy, no seals with characters, no logos or watermark. Full bleed single image, no panels. Match the dark ink/mineral-gold texture and expressive aesthetic of a premium ancient-drama title card.
