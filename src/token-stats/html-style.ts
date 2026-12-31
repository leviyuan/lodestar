/** 跟随单文件报告一起发送，不请求外部资源。 */
export const reportStyle = `
:root {
  color-scheme:dark;
  --bg:#0c0e13;--panel:#15181f;--line:#292d37;--track:#262c36;--selected:#2e3440;
  --text:#f2f6fb;--secondary:#c1c8d6;--muted:#909aaf;--mint:#48dfc4;
  --lilac:#9492ff;--amber:#ffb472;--sky:#54a5ff;--rose:#ee89b1;
  --gap:16px;--pad:24px;--radius:18px;--axis:54px;--gutter:12px;
  --middle:clamp(66px,9svh,94px);--input:#58b9ff;--output:#b09bff;--cache:#48dfc4;
  --codex:var(--mint);--claude:var(--amber);--dsh:var(--sky);--agy:var(--lilac);
}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums;-webkit-font-smoothing:antialiased}
main{max-width:1380px;margin:auto;padding:0 clamp(16px,3vw,46px)}
h1,h2,h3{margin:0;font-weight:580}
h1{font-size:17px;line-height:1.1;padding-left:15px;border-left:1px solid #3b4150;margin-left:6px;letter-spacing:-.4px}
h2{font-size:16px;letter-spacing:-.35px}
small{color:var(--muted);font-size:12px;font-weight:450}
b,strong{font-weight:600}
a{color:var(--mint);text-decoration:none}
a:hover{text-decoration:underline}
i{display:inline-block;font-style:normal}
button,select{color:inherit;font:inherit;background:none;border:0;padding:0}
button,label,select,summary{cursor:pointer;user-select:none;outline-offset:2px;-webkit-tap-highlight-color:transparent}
button,select,summary{font-size:13px;white-space:nowrap;font-weight:540}
button:focus-visible,select:focus-visible,summary:focus-visible,a:focus-visible{outline:2px solid var(--mint)}
button:disabled{cursor:default}
.icon{width:16px;height:16px;flex:none}
.dot{width:9px;height:9px;background:var(--color);border-radius:50%;flex:none;margin-right:8px}
.short,.menu-count,.model-picker{display:none}
.stage{display:flex;flex-direction:column;height:100vh;height:100svh;min-height:702px;padding-top:clamp(14px,2.4vh,28px)}
header,.identity,.range,.toolbar,.tabs,.tabs button,.switch,.section-head,.headline,.headline h3,.stage-foot,#facts,#models,.model-chips,.categories,.toggle,.details-head,.details-head h2,summary{display:flex;align-items:center}
header{gap:24px}
.identity{gap:9px;margin-right:auto;white-space:nowrap}
.identity svg{height:34px;width:34px;color:var(--mint)}
.identity b{font-size:23px;font-weight:685;letter-spacing:-.85px}
.range{color:var(--secondary);gap:9px;font-size:13px;white-space:nowrap}
.range .icon{color:var(--muted)}
.switch{background:var(--panel);padding:4px;border-radius:11px;gap:2px;border:1px solid var(--line)}
.switch button{line-height:1.4;color:var(--muted);padding:6px 13px;border-radius:7px;transition:background .17s,color .17s}
.switch button:hover,.tabs button:hover,#models button:hover{color:var(--text)}
.periods button[aria-pressed=true]{background:var(--selected);color:var(--text)}
.toolbar{margin:14px 0 16px;border-bottom:1px solid var(--line);justify-content:space-between}
.tabs{align-self:stretch;gap:26px}
.tabs button{padding:15px 1px;color:var(--muted);font-size:14px;transition:color .18s,box-shadow .18s}
.tabs button[aria-pressed=true]{color:var(--text);box-shadow:inset 0 -2px var(--mint)}
.metric{background:none;border:none;padding:0 0 6px;gap:4px}
.metric button[aria-pressed=true]{color:var(--mint);background:#48dfc417}
#models:empty{display:none}
#models{margin:-3px 0 14px;gap:7px}
.model-chips{gap:7px;min-width:0}
#models button,.model-picker{align-items:center;display:inline-flex;min-width:0;padding:7px 13px;background:var(--panel);color:var(--secondary);border-radius:9px;border:1px solid var(--line);font-size:12px}
#models button[aria-pressed=true]{background:var(--selected);border-color:#495365;color:var(--text)}
#models>button{flex:none}
#models button span{overflow:hidden;text-overflow:ellipsis}
.model-picker{position:relative;display:none;background:transparent;flex:none}
.model-picker.many{display:inline-flex}
.model-picker:has(:focus-visible){outline:2px solid var(--mint)}
.menu-count{display:inline-block;color:var(--secondary)}
.menu-count:after{content:"";display:inline-block;width:6px;height:6px;margin:0 1px 3px 10px;border-right:1.5px solid;border-bottom:1.5px solid;transform:rotate(45deg)}
.model-picker select{position:absolute;inset:0;width:100%;height:100%;opacity:0}
select option{background:var(--panel)}
.charts{flex:1;min-height:0;display:grid;grid-template-columns:minmax(0,2.18fr) minmax(330px,1fr);grid-template-rows:minmax(0,1fr);gap:var(--gap)}
.panel,.ledger{min-width:0;border-radius:var(--radius);background:var(--panel);border:1px solid var(--line);padding:var(--pad)}
.trend{display:flex;flex-direction:column;gap:22px;padding-bottom:44px}
.categories{gap:10px}
.toggle{flex:1;min-width:0;gap:9px;position:relative;padding:11px 13px;min-height:47px;border-radius:11px;background:#191e27;border:1px solid var(--line);color:var(--muted);font-size:13px;transition:color .16s,border-color .16s,background .16s}
.toggle input{position:absolute;inset:0;opacity:0;width:100%;height:100%;cursor:pointer;margin:0}
.toggle:has(:checked){background:color-mix(in srgb,var(--color) 7%,var(--panel));border-color:color-mix(in srgb,var(--color) 30%,var(--line));color:var(--text)}
.toggle:has(:focus-visible){outline:2px solid var(--color);outline-offset:3px}
.toggle:hover{border-color:var(--color)}
.check{flex:none;width:16px;height:16px;border-radius:5px;border:1.5px solid #657187;display:grid;place-items:center;transition:.16s}
.toggle input:checked+.check{background:var(--color);border-color:var(--color)}
.toggle input:checked+.check:after{content:"";height:7px;width:4px;transform:rotate(45deg);border:solid var(--bg);border-width:0 2px 2px 0;margin-top:-2px}
.toggle b{margin-left:auto;font-size:14px;white-space:nowrap}
.toggle input:checked~b{color:var(--color)}
.stage-foot{min-height:54px;padding:10px 3px;gap:12px;justify-content:space-between}
#facts{gap:6px 24px;font-size:12px;color:var(--muted);flex-wrap:wrap}
#facts b{color:var(--secondary);margin-left:6px}
.warning{color:var(--amber)}
.stage-foot a,.details-head a{font-size:13px;white-space:nowrap}
.plot{flex:1;display:flex;flex-direction:column;min-height:0}

.headline{gap:16px}
.headline h3{gap:7px;font-size:14px;color:var(--secondary);font-weight:520;white-space:nowrap}
.headline .icon{color:var(--mint)}
.headline strong{font-size:32px;letter-spacing:-1.15px;line-height:1.26;font-weight:630}
.headline span{margin-left:auto;color:var(--muted);font-size:12px;white-space:nowrap}
.headline b{color:var(--secondary);font-size:14px;margin-left:5px}
.headline.line{height:var(--middle);padding-bottom:6px}
.headline.line strong{font-size:22px;letter-spacing:-.65px}
.headline.line .icon,.lower,.marker{color:#f6c279}
.axes{position:relative;margin-top:36px;flex:1;min-height:0;display:grid;grid-template-rows:minmax(0,2.2fr) var(--middle) minmax(0,1fr)}
.upper,.lower{position:relative;margin:0 var(--gutter) 0 var(--axis)}
.upper,.lower{min-height:0}
.guide{position:absolute;width:100%;border-bottom:1px dashed var(--line);display:block;font-size:11px;color:var(--muted)}
.guide:first-child{border-bottom-style:solid}
.guide span{position:absolute;right:calc(100% + 11px);transform:translateY(-50%);white-space:nowrap}
.columns,.targets,.area{position:absolute;display:flex;inset:0}
.columns,.area{align-items:end}
.slot{flex:1;height:100%;min-width:0;display:flex;align-items:end;justify-content:center}
.bar{width:66%;max-width:46px;height:100%;display:flex;flex-direction:column-reverse;position:relative;align-items:stretch}
.bar i,.meter i,.band i{background:var(--color);flex:none}
.bar i:last-of-type{border-radius:4px 4px 0 0}
.peak{position:absolute;left:50%;transform:translateX(-50%);font-size:11px;font-weight:600;white-space:nowrap;background:var(--panel);padding:0 3px}
.peak.end{left:auto;right:0;transform:none}
.peak.start{left:0;transform:none}
.area{display:block;overflow:visible;width:100%;height:100%}
.targets{left:var(--axis);right:var(--gutter)}
.day{appearance:none;display:grid;grid-template-rows:minmax(0,2.2fr) var(--middle) minmax(0,1fr);grid-template-columns:100%;flex:1 1 0;min-width:0;padding:0;margin:0;border:0;background:transparent;position:relative;cursor:crosshair;font:inherit;color:inherit;outline-offset:2px;touch-action:pan-y;-webkit-tap-highlight-color:transparent}
.day:focus-visible{outline:1.5px solid var(--mint)}
.targets:not(.focus-only) .day:hover,
.targets:is(.focus-only,:not(:has(.day:hover))) .day:focus{--inspect:block;--highlight:#d2e5ff10}
.day .track,.day:before{background:var(--highlight,transparent)}
.day:before{content:"";grid-row:1;border-radius:5px}
.track{position:relative;width:100%;grid-row:3}
.marker{position:absolute;left:50%;transform:translate(-50%,50%);background:currentColor;border-radius:50%;width:8px;height:8px;box-shadow:0 0 0 2px var(--panel)}
.tick{position:absolute;left:50%;transform:translateX(-50%);top:calc(100% + 11px);font-size:11px;color:var(--muted);white-space:nowrap}
.tooltip{white-space:normal;position:absolute;pointer-events:none;top:6px;left:50%;transform:translateX(-50%);width:254px;z-index:3;color:var(--text);border-radius:12px;border:1px solid #454e60;background:#20252ffb;box-shadow:0 10px 24px #04071159;padding:12px 15px;font-size:12px;text-align:left}
.left .tooltip{left:-9px;transform:none}.right .tooltip{left:auto;right:-9px;transform:none}
.tooltip,.marker{display:var(--inspect,none)}
.axes:has(.day:focus,.targets:not(.focus-only) .day:hover) .peak{visibility:hidden}
.tooltip strong{display:flex;justify-content:space-between;margin-bottom:7px}
.tooltip>span{display:flex;align-items:center;line-height:1.7;color:var(--secondary)}
.tooltip small{flex:none;width:4.6em;text-align:right;font-size:.94em;color:var(--secondary)}
.tip-key{min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-right:8px}.tooltip b{margin-left:auto;white-space:nowrap;color:var(--text);font-weight:560}
.tip-total{border-top:1px solid #ffffff25;margin-top:7px;padding-top:6px}
.section-head{justify-content:space-between;gap:10px}
.distribution{display:flex;flex-direction:column;min-height:0;gap:14px}
.ring{position:relative;display:grid;place-items:center;flex:none;margin:auto;aspect-ratio:1;width:min(78%,clamp(146px,27svh,282px))}
.ring svg{transform:rotate(-90deg);width:100%;height:100%;overflow:visible}
.ring circle{stroke:var(--color,var(--track))}
.interactive .ring circle[data-action]{cursor:pointer;pointer-events:stroke;transition:stroke-width .15s}
.interactive .ring circle[data-action]:hover{stroke-width:27}
.ring-label{position:absolute;display:grid;grid-template-columns:minmax(0,1fr);width:62%;text-align:center;gap:3px}
.ring-label b{font-size:clamp(23px,2.3vw,34px);line-height:1.24;letter-spacing:-.9px}
.ring-label span{font-size:13px;color:var(--color);font-weight:580;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.slices{display:flex;flex-direction:column;min-height:0;overflow:auto;overscroll-behavior:contain;scrollbar-width:thin;margin:0 -7px}
.slice{flex:none;display:grid;align-items:center;grid-template-columns:minmax(0,1fr) auto 54px;gap:7px;font-size:13px;min-height:43px;border-radius:8px;padding:6px 7px;text-align:left;outline-offset:-2px;background:none}
.slice:is(:hover,:focus-visible){background:var(--selected)}
.slice>span:first-child{display:flex;align-items:center;color:var(--secondary);min-width:0}
.slice-name{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.slice small{text-align:right}
.slice b{font-weight:580;white-space:nowrap}
.slice.muted{opacity:.48}
#details{padding:18px 0 40px;min-height:100vh;min-height:100svh}
.details-head{justify-content:space-between;gap:14px;margin:0 4px 18px}
.details-head>div{min-width:0;overflow-wrap:anywhere}
.details-head h2{gap:9px;margin-bottom:5px;font-size:19px}
.details-head small{display:block}
summary{display:flex;align-items:center;list-style:none;padding:16px var(--pad);gap:10px;color:var(--secondary)}
summary::-webkit-details-marker{display:none}
summary:after{content:"";margin:-4px 4px 0 auto;width:7px;height:7px;border:solid var(--muted);border-width:0 1.6px 1.6px 0;transform:rotate(45deg)}
details[open] summary:after{transform:rotate(225deg);margin-top:4px}
.ledger{padding:0;overflow:hidden;margin-bottom:var(--gap)}
.cache-note{padding:0 var(--pad) 14px;color:var(--secondary);font-size:12px}
.cache-list{display:flex;flex-wrap:wrap;gap:1px;background:var(--line);border-top:1px solid var(--line)}
.cache-model{flex:1 1 320px;padding:16px var(--pad);min-width:0;background:var(--panel)}
.cache-head{display:flex;align-items:baseline;gap:10px;font-size:15px}
.cache-head strong{overflow-wrap:anywhere}
.cache-head b{margin-left:auto;color:var(--text);white-space:nowrap}
.cache-bar{display:flex;height:5px;overflow:hidden;margin:12px 0 0;border-radius:4px;background:var(--amber)}
.cache-bar i{background:var(--mint)}
.cache-parts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:5px;margin-top:12px}
.cache-parts>div{display:grid;align-content:start;gap:2px;overflow-wrap:anywhere}
.cache-parts>div:last-child{text-align:right}
.cache-parts b{font-size:13px;color:var(--secondary)}
.cache-parts .dot{width:7px;height:7px;margin-right:5px}
.scroll{max-height:calc(100svh - 180px);overflow:auto;overscroll-behavior-x:contain;scrollbar-width:thin}
table{border-collapse:separate;border-spacing:0;width:100%;font-size:13px;text-align:right;white-space:nowrap}
th{text-align:inherit;font-weight:500}
th,td{padding:12px 12px;border-bottom:1px solid var(--line)}
tr>*:first-child{text-align:left;padding-left:var(--pad);position:sticky;left:0;z-index:1;background:var(--panel)}
tr>*:last-child{padding-right:var(--pad)}
thead th,thead tr>*:first-child{font-size:12px;color:var(--muted);position:sticky;top:0;z-index:2;background:#1d222c}
thead tr>*:first-child{z-index:3}
td.amount{color:var(--mint)}
tbody tr:hover>*{background:#212630}
tbody tr:last-child>*{border-bottom:0}
th small{margin-left:5px}
@media(prefers-reduced-motion:no-preference){
  html{scroll-behavior:smooth}
  @keyframes arrive{from{opacity:.35;transform:translateY(3px)}to{opacity:1;transform:none}}
  .interactive :is(.ring-label,.slice,.model-chips){animation:arrive .28s ease-out both}
}
@media(prefers-reduced-motion:reduce){*{transition:none!important}}
@media(max-height:765px){
  :root{--pad:17px;--middle:64px}
  .stage{padding-top:14px}.toolbar{margin:6px 0 12px}#models{margin:0 0 10px}
  .trend{gap:13px;padding-bottom:36px}.axes{margin-top:28px}
  .ring{width:min(55%,22vh)}.stage-foot{min-height:42px}
}
@media(max-width:1120px){
  :root{--pad:19px;--gap:14px;--axis:49px}
  .charts{grid-template-columns:minmax(0,1.95fr) minmax(310px,1fr)}
  .toggle{gap:7px;padding:9px}
  .toggle b{font-size:13px}.categories{gap:8px}
  .tabs{gap:19px}.ring-label b{font-size:25px}
  .slice{font-size:12px;grid-template-columns:minmax(0,1fr) auto 48px}
}
@media(max-width:955px){
  :root{--pad:16px;--gap:11px;--radius:15px}
  .charts{grid-template-columns:minmax(0,1.64fr) minmax(274px,1fr)}
  header{gap:14px}
  .identity b{font-size:20px}.identity svg{height:30px;width:30px}
  .identity h1{font-size:15px}
  .range{font-size:12px;gap:7px}
  .switch button{font-size:12px;padding:6px 10px}
  .tabs button{font-size:13px}.tabs{gap:16px}
  .dot{height:8px;width:8px;margin-right:6px}
  .headline{gap:10px}.headline strong{font-size:27px}
  .headline span{font-size:11px}.headline b{font-size:12px}
  .peak,.guide,.tick{font-size:10px}
  .tooltip{width:228px;padding:10px;font-size:11px}
  .tooltip .full{display:none}.tooltip .short{display:inline}
  .toggle{display:grid;grid-template-columns:auto 1fr;column-gap:6px;row-gap:4px;font-size:12px}
  .toggle b{margin-left:0;grid-column:1/-1;font-size:15px}.check{width:14px;height:14px}
  .slice{grid-template-columns:minmax(0,1fr) auto 44px;gap:5px}.slice small{font-size:11px}
}
@media(max-width:815px){
  :root{--middle:65px}
  main{padding:0 16px}
  .stage{min-height:813px;padding-top:16px}
  header{display:grid;grid-template-columns:1fr auto;row-gap:11px}
  .range{grid-row:2;grid-column:1/-1}
  .periods:has(button:nth-child(5)) button{padding-inline:5px}
  .toolbar{margin:4px 0 13px}
  .full{display:none}.short{display:inline}
  .charts{grid-template-columns:minmax(0,1fr);grid-template-rows:minmax(0,1fr) clamp(175px,22svh,216px)}
  .distribution{display:grid;grid-template-columns:minmax(85px,.8fr) minmax(0,1.6fr);grid-template-rows:auto minmax(0,1fr);gap:8px 20px;align-items:center}
  .distribution .section-head{grid-column:1/-1}
  .ring{height:100%;width:auto;max-width:100%;max-height:152px;margin:auto}
  .ring-label b{font-size:21px}.ring-label span{font-size:11px}
  .slices{align-self:stretch}
  .slice{font-size:13px;grid-template-columns:minmax(0,1fr) auto 55px;min-height:33px}
  .trend{padding-bottom:36px;gap:13px}.axes{margin-top:26px}
  .toggle{display:flex;padding:9px 12px;gap:7px}
  .toggle b{margin-left:auto;font-size:13px}
  #models{margin:0 0 12px}
  .model-picker.many{flex:none}
  .ledger th,.ledger td{font-size:12px;padding:11px 9px}
  .prices tr>*:first-child{white-space:normal;min-width:143px;max-width:150px;overflow-wrap:anywhere}
}
@media(max-width:550px){
  :root{--gap:10px;--pad:14px;--axis:40px;--gutter:9px;--middle:clamp(54px,7svh,74px)}
  main{padding:0 12px}
  .stage{height:auto;min-height:100vh;min-height:100svh;padding-top:15px}
  header{grid-template-columns:1fr auto;column-gap:4px;row-gap:14px}
  .identity{gap:6px}
  .identity h1{font-size:14px;padding-left:10px;margin-left:4px}
  .identity svg{height:26px;width:26px}.identity b{font-size:18px}
  .range{grid-column:2;grid-row:1;font-size:10px;color:var(--muted)}
  .range .icon{display:none}
  .periods{grid-column:1/-1;grid-row:2;justify-self:start}
  .switch{padding:3px;gap:0}
  .switch button{font-size:12px;padding:7px 10px}
  .toolbar{position:relative;margin:3px 0 10px}
  .tabs{justify-content:space-between;gap:4px;width:100%}
  .tabs button{padding:12px 2px;font-size:12px}
  .metric{position:absolute;right:0;bottom:calc(100% + 4px)}
  .metric button{padding:7px 9px}
  #models,.model-chips{gap:5px}
  #models{margin-bottom:10px}
  #models button{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;font-size:11px;padding:8px 9px}
  #models:has(.model-picker.many) .model-chips button:nth-child(3){display:none}
  .model-picker{padding:8px 9px;font-size:11px}
  #models .model-chips button{max-width:154px}
  .charts{--ring-height:clamp(177px,22svh,197px);min-height:calc(316px + var(--gap) + var(--ring-height));grid-template-rows:minmax(0,1fr) var(--ring-height)}
  .trend{padding:13px var(--pad) 33px;gap:14px}
  .categories{gap:7px}
  .toggle{display:grid;padding:8px 9px;gap:4px 5px;font-size:11px;border-radius:9px}
  .toggle b{margin:0;font-size:14px}
  .headline h3{font-size:12px;gap:5px}.icon{width:14px;height:14px}
  .headline strong{font-size:23px;letter-spacing:-.55px}
  .headline.line strong{font-size:19px}
  .headline span,.headline b{font-size:11px}.headline b{margin-left:1px}
  .axes{margin-top:25px}
  .bar{width:69%}.bar i:last-of-type{border-radius:2px 2px 0 0}
  .tick{top:calc(100% + 8px)}.guide span{right:calc(100% + 6px)}
  .tooltip{width:min(59vw,228px);top:auto;bottom:calc(100% + 8px);padding:9px 11px}
  .distribution{grid-template-columns:100px minmax(0,1fr);gap:6px 15px;padding-block:12px}
  .ring{width:100%;height:auto;max-height:none}.ring-label{width:65%}
  .ring-label b{font-size:18px;letter-spacing:-.65px}
  .ring-label span{font-size:10px;white-space:normal;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;line-height:1.15;overflow-wrap:anywhere}
  .slice{font-size:12px;grid-template-columns:minmax(0,1fr) auto 41px;padding:6px;min-height:31px}
  .section-head h2{font-size:15px}.section-head small{font-size:11px}
  .dot{width:7px;height:7px;margin-right:5px}
  .stage-foot{gap:8px;min-height:44px;padding:9px 1px}
  #facts{min-width:0;gap:4px 10px;font-size:10px}
  #facts span:not(.warning){white-space:nowrap}
  #facts b{margin-left:2px}
  .stage-foot a,.details-head a{font-size:11px}
  .cache-parts small{font-size:11px}
  .cache-parts b{font-size:12px}
  summary{font-size:13px;padding:14px var(--pad)}
  header:has(.periods button:nth-child(4)) .periods{justify-self:stretch;justify-content:space-between}
  header:has(.periods button:nth-child(4)) .periods button{flex:auto}
  header:has(.periods button:nth-child(5)) .periods button{padding-inline:3px;font-size:11px}
  header:has(.periods button:nth-child(4)) + .toolbar{flex-wrap:wrap}
  header:has(.periods button:nth-child(4)) + .toolbar .metric{position:static;width:100%;padding:0 0 5px}
  header:has(.periods button:nth-child(4)) + .toolbar .metric button{flex:1;text-align:center}
}
@media(min-width:381px) and (max-width:550px){
  #models:has(.model-picker.many) .model-chips.compact button{padding-inline:4px}
  #models:has(.model-picker.many) .model-chips.compact button:nth-child(3){display:flex}
}
@media(max-width:380px){
  :root{--pad:12px;--axis:36px}
  main{padding-inline:9px}
  .identity b{display:none}.identity h1{padding:0;border:0;margin:0;font-size:15px}
  .range{font-size:11px}
  .periods button,.metric button{font-size:11px;padding:7px}
  .tabs button{font-size:11px}
  .headline{gap:7px}.headline strong{font-size:20px}.headline span{font-size:10px}
  .headline .icon,.day:nth-child(26) .tick{display:none}
  #models .model-chips button{padding:8px 6px}
  #models .dot{width:6px;height:6px;margin-right:4px}
  .guide,.tick{font-size:9px}
  .distribution{grid-template-columns:86px minmax(0,1fr);gap:6px 12px}
  .ring-label b{font-size:14px}.ring-label span{font-size:9px}
  .slice{font-size:11px;grid-template-columns:minmax(0,1fr) auto 36px;gap:4px}
  .slice small{font-size:10px}
  .toggle{padding:7px}.toggle b{font-size:12px}
  .tooltip{font-size:10px;padding:7px 9px}
  #facts span:nth-child(2):not(.warning){display:none}
}
@media print{
  *{print-color-adjust:exact;-webkit-print-color-adjust:exact}
  main{padding:0}.stage{height:auto;min-height:0;display:block}.charts{height:580px}
  .scroll,.slices{max-height:none;overflow:visible}
  .panel,tr{break-inside:avoid}
  #details{break-before:page}
  .ledger table{font-size:9px}.ledger th,.ledger td{padding:6px 3px}
  .day .tooltip,.stage-foot a,.details-head a{display:none!important}
}
`
