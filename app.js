(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  // Declared at the top, not where it was first needed: functions above this
  // line use it.
  const {packMask,unpackMask}=OutlineRle;
  const els = {
    fileInput:$('fileInput'),dropZone:$('dropZone'),fileMeta:$('fileMeta'),processBtn:$('processBtn'),status:$('pipelineStatus'),
    canvasWrap:$('canvasWrap'),canvas:$('editorCanvas'),emptyMessage:$('emptyMessage'),brushTool:$('brushTool'),eraserTool:$('eraserTool'),
    brushSize:$('brushSize'),brushSizeText:$('brushSizeText'),undoBtn:$('undoBtn'),resetEditsBtn:$('resetEditsBtn'),fitBtn:$('fitBtn'),
    pdfBtn:$('pdfBtn'),svgBtn:$('svgBtn'),pngBtn:$('pngBtn'),jsonBtn:$('jsonBtn'),toast:$('toast'),
    whiteSwatch:$('whiteSwatch'),whiteCustom:$('whiteCustom'),whiteCustomWrap:$('whiteCustomWrap'),cutSwatch:$('cutSwatch'),
    whitePreview:$('whitePreview'),whiteInfo:$('whiteInfo'),outputName:$('outputName'),
    editWhiteTint:$('editWhiteTint'),editWhiteTintText:$('editWhiteTintText'),editTintLabel:$('editTintLabel'),
    scaffoldWidth:$('scaffoldWidth'),scaffoldMeta:$('scaffoldMeta'),tabWarning:$('tabWarning'),
    metricStatus:$('metricStatus'),metricSize:$('metricSize'),metricComponents:$('metricComponents'),metricHoles:$('metricHoles'),metricWebs:$('metricWebs'),
    modeSingle:$('modeSingle'),modeSheet:$('modeSheet'),singleExportBox:$('singleExportBox'),sheetExportBox:$('sheetExportBox'),expoSummary:$('expoSummary')
  };
  // State used to be one object with 29 fields, and every function received all
  // of them, so nothing showed which ones a function owned: a reader could not
  // tell a job field from a view toggle, or a computed mask from a brush cursor.
  // It is grouped by domain now - the same domains the modules split along.
  // Fields the app adds later (croppedCanvas, cutCfg, prefitLoops, exportMode,
  // keyringInfo on the keyring site) stay undeclared, exactly as they were.
  const state={
    // what is being worked on, and whether the result can still be trusted
    job:{file:null,sourceBitmap:null,sourceName:'',dirty:false,customFileName:false,busy:false,loadVersion:0,flipX:false},
    // pixels, and the scale they are measured in
    art:{artCanvas:null,overlayCanvas:null,w:0,h:0,ppm:0},
    // everything computed from those pixels
    geometry:{artMask:null,whitePaths:[],whiteAreaMm2:0,autoMask:null,mask:null,metrics:null,cutLoops:null,cutVectorInfo:null},
    // the brush editor's own bookkeeping
    editor:{tool:'brush',painting:false,lastPoint:null,history:[],cursor:null},
    // what the operator has chosen to see
    view:{showArt:true,showWhite:true,showCut:true},
  };
  let batchFiles=[],batchBusy=false;
  // Default white density for single mode and for batch items not yet given
  // their own; once processed, each work-list object carries its whiteTint.
  let tintDefault=100;
  // One editing operation at a time. A tab click can never interleave with
  // the middle of a batch item and leave `state` half-loaded.
  let editorQueue=Promise.resolve();
  // Bumped whenever the file list is replaced. An in-flight run that sees a
  // newer generation stops writing instead of filling the new batch.
  let batchGeneration=0;
  // Pure helpers live in shared/imaging.js (one source for all three sites).
  // Destructured once here so the call sites below read exactly as before.
  const {
    appendCanvasPaths,
    baseSpotFree,
    blobFromCanvas,
    boundaryLoops,
    canvasFromBlob,
    clamp,
    closing,
    components,
    cropBoxFor,
    cropCanvas,
    detectNecks,
    dilate,
    distanceField,
    download,
    drawCapsule,
    edt1d,
    erode,
    filenameStem,
    fillHoles,
    makeWhitePaths,
    pathsArea,
    pathsToSvg,
    rasterPatchLoopsMm,
    refineWhiteToAlpha,
    refreshPlacementMatrix,
    removeSmall,
    segmentInside,
    sleep,
    stats,
    thumbnailDataUrl,
    // The limits the helpers measure against, published next to them.
    MAX_DPI, MAX_AREA_PX, PAD_MM, MIN_CORE_MM2, WHITE_CHOKE_MM, WHITE_OPEN_MM
  } = window.OutlineImaging;
  
  // Results live in a store that requires an explicit slot on every write,
  // so a tab switch mid-batch can no longer redirect a result.
  const batchStore=new OutlineBatchStore.BatchStore(0);
  // The snapshot arrives grouped the way state is, and each group is published
  // into its own object in the same tick. That is still one atomic publish:
  // RenderState only calls this once the whole snapshot is built and no newer
  // commit superseded it, which is the guarantee the restore race rests on.
  const renderState=new OutlineRenderState.RenderState(snapshot=>{if(!snapshot)return;for(const g in snapshot)Object.assign(state[g],snapshot[g]);});
  const pdfNestingItems=[];
  // Debug handle: lets the test suite observe internal work without scraping the UI.
  window.__outline={state,batchStore,renderState,pdfNestingItems};
  // ---------------------------------------------------------------- nest counts
  // The nest list holds one row per design — imported PDFs and converted batch
  // results alike — and the operator types how many pieces of each go on the
  // sheets. Keys are stable across renders: `pdf:<n>`, `batch:<slot>`, `live`.
  const nestQty=new Map();
  const nestThumbCache=new Map();
  let nestKeySeed=0,nestDesigns=[],nestThumbToken=0;
  const MAX_NEST_QTY=999,NEST_THUMB_LIMIT=12;
  // The vendored ClipperLib only auto-publishes to `window` when a DOM exists, so
  // hand the nesting engine the module explicitly. Without this the outline
  // offset silently does nothing and items pack with zero clearance.
  (function injectClipper(){
    const lib=window.ClipperLib||window.__clipperModule;
    if(lib&&window.OutlineNesting&&window.OutlineNesting.exposeClipper)window.OutlineNesting.exposeClipper(lib);
    // The engine is shared; the product rule is not. Rotation freedom is a site
    // decision, declared once here so no call site has to remember it and an
    // unknown policy can only narrow to this default, never widen.
    if(window.OutlineNesting&&window.OutlineNesting.setDefaultRotPolicy)window.OutlineNesting.setDefaultRotPolicy('long-side');
  })();
  // Source pixels are the budget: never upscale, never downscale below what the
  // file carries at the requested physical size. The cap is the press
  // addressability; the area cap keeps one canvas inside browser memory.
  // MAX_DPI, MAX_AREA_PX, PAD_MM, MIN_CORE_MM2 and the WHITE_* pair come from
  // shared/imaging.js, together with the helpers that measure against them.
  let toastTimer=0;

  // Everything processPipeline() reads, serialised. A saved batch result is only
  // reusable while this string is unchanged, so ANY setting change (mirror,
  // offset, height, tab, gap-fill...) invalidates it automatically.
  const SETTING_IDS=['offsetInput','heightInput','webInput','gapInput','tabWidthInput','tabDepthInput','taperInput','tipRadiusInput','speckInput','alphaInput'];
  
  // The signature and the ids it is built from are both observable: a test can
    // then walk every setting this site actually has instead of hardcoding a
    // list that quietly stops matching the page.
    try{window.__outlineDebug=Object.assign(window.__outlineDebug||{},{settingsKey:()=>settingsKey(),settingIds:()=>SETTING_IDS.slice(),settings:()=>settings(),saveBatchInto:(i)=>saveBatchInto(i),restoreBatchItem:(i)=>restoreBatchItem(i),selectBatchItem:(i)=>selectBatchItem(i),processBatch:()=>processBatch(),withEditor:(f)=>withEditor(f),loadFile:(f,slot)=>loadFile(f,slot)});}catch(_){ }
  function settings(){
    const number=(id,fallback)=>{const el=$(id),value=Number(el.value);return el.value!==''&&Number.isFinite(value)?value:fallback;};
    const height=number('heightInput',148.5),tabDepth=number('tabDepthInput',3),offset=number('offsetInput',2);
    // `targetHeight` is the long-side budget now (the field name is kept so
    // saved batch rows stay valid); processPipeline splits it per axis.
    return {targetHeight:height,offset,webWidth:number('webInput',10),gap:number('gapInput',4),
      tabWidth:number('tabWidthInput',30),tabDepth,
      taper:number('taperInput',1),tipR:number('tipRadiusInput',.75),speck:number('speckInput',1),alpha:number('alphaInput',8),
      flipX:!!state.job.flipX};
  }
  
  
  


  function roundedRectMask(w,h,cx,top,bottom,widthPx,rPx){const out=new Uint8Array(w*h),half=widthPx/2,left=cx-half,right=cx+half;const x0=Math.max(0,Math.floor(left)),x1=Math.min(w-1,Math.ceil(right));const y0=Math.max(0,Math.floor(top)),y1=Math.min(h-1,Math.ceil(bottom));const r=Math.min(rPx,(right-left)/2,(bottom-top)/2);
    for(let y=y0;y<=y1;y++)for(let x=x0;x<=x1;x++){const qx=Math.abs(x+.5-cx)-(half-r),qy=Math.abs(y+.5-(top+bottom)/2)-((bottom-top)/2-r);const ox=Math.max(qx,0),oy=Math.max(qy,0);const d=Math.hypot(ox,oy)+Math.min(Math.max(qx,qy),0)-r;if(d<=0)out[y*w+x]=1;}
    return out;
  }
  function addTab(mask,w,h,cx,bottom,ppm,settings){
    const c=document.createElement('canvas');c.width=w;c.height=h;const ctx=c.getContext('2d');const half=settings.tabWidth/2,depth=settings.tabDepth,taper=settings.taper,r=Math.min(settings.tipR,depth/2,half-taper);
    const leftTop=cx-half,rightTop=cx+half,leftBottom=cx-half+taper,rightBottom=cx+half-taper;
    ctx.beginPath();ctx.moveTo(leftTop*ppm,bottom*ppm);ctx.lineTo(rightTop*ppm,bottom*ppm);
    // Symmetric side taper; approach and leave each bottom corner on distinct
    // tangents so both arcTo calls make true, mirrored R arcs.
    ctx.lineTo(rightBottom*ppm,(bottom+depth-r)*ppm);
    ctx.arcTo(rightBottom*ppm,(bottom+depth)*ppm,(rightBottom-r)*ppm,(bottom+depth)*ppm,r*ppm);
    ctx.lineTo((leftBottom+r)*ppm,(bottom+depth)*ppm);
    ctx.arcTo(leftBottom*ppm,(bottom+depth)*ppm,leftBottom*ppm,(bottom+depth-r)*ppm,r*ppm);
    ctx.lineTo(leftTop*ppm,bottom*ppm);ctx.closePath();ctx.fillStyle='#fff';ctx.fill();
    // Concave root fillets where the flanks meet the bar/product bottom line
    // (vector twin: CutVector.tabPoly). Clamped to the room left on the flank.
    const rp=CutVector.tabRootParams(depth,settings.tabWidth,taper,settings.tipR,CutVector.TAB_ROOT_RADIUS_MM);
    if(rp.r>0){const Lf=rp.Lf;for(const sgn of [1,-1]){
      const cornerX=cx+sgn*half,cornerY=bottom;
      const e1x=sgn,e1y=0,e2x=-sgn*taper/Lf,e2y=(depth-r)/Lf;
      const bx=e1x+e2x,by=e1y+e2y,bl=Math.hypot(bx,by),dC=rp.r/Math.sin(rp.phi/2);
      const Cx=(cornerX+bx/bl*dC)*ppm,Cy=(cornerY+by/bl*dC)*ppm;
      const T1x=(cornerX+e1x*rp.t)*ppm,T1y=cornerY*ppm;
      const T2x=(cornerX+e2x*rp.t)*ppm,T2y=(cornerY+e2y*rp.t)*ppm;
      const a1=Math.atan2(T1y-Cy,T1x-Cx),a2=Math.atan2(T2y-Cy,T2x-Cx);
      let span=a2-a1;while(span>Math.PI)span-=2*Math.PI;while(span<-Math.PI)span+=2*Math.PI;
      ctx.beginPath();ctx.moveTo(cornerX*ppm,cornerY*ppm);ctx.lineTo(T1x,T1y);
      ctx.arc(Cx,Cy,rp.r*ppm,a1,a1+span,span<0);ctx.closePath();ctx.fill();
    }}
    const data=ctx.getImageData(0,0,w,h).data,out=mask.slice();for(let i=0;i<out.length;i++)if(data[i*4+3]>0)out[i]=1;return out;
  }
  function findCrossings(mask,w,h,x){const out=[];x=Math.round(x);if(x<1||x>=w-1)return out;for(let y=1;y<h-1;y++){if(mask[y*w+x]!==mask[(y-1)*w+x])out.push([x,y]);}return out;}
  function localJunctionBlend(mask,w,h,ppm,cx,top,bottom,scaffoldWidth){const crossings=[...findCrossings(mask,w,h,cx-scaffoldWidth*ppm/2),...findCrossings(mask,w,h,cx+scaffoldWidth*ppm/2)];if(!crossings.length)return {mask,junctions:0};const smooth=closing(mask,w,h,1.5*ppm),out=mask.slice(),r=5*ppm,r2=r*r;for(const [x,y] of crossings){const x0=Math.max(0,Math.floor(x-r)),x1=Math.min(w-1,Math.ceil(x+r)),y0=Math.max(0,Math.floor(y-r)),y1=Math.min(h-1,Math.ceil(y+r));for(let yy=y0;yy<=y1;yy++)for(let xx=x0;xx<=x1;xx++){const dx=xx-x,dy=yy-y;if(dx*dx+dy*dy<=r2)out[yy*w+xx]=smooth[yy*w+xx];}}return {mask:out,junctions:crossings.length};}

  async function processPipeline(){
    if(!state.job.file)return;const s=settings();
    // The size input is the LONG SIDE of the final cut: the silhouette is fit
    // into the budget box below and whichever axis binds lands exactly on it.
    // Vertically the budget pays 2×offset + tab depth (the tab hangs down);
    // horizontally it pays only 2×offset.
    const activeHeight=s.targetHeight-2*s.offset-s.tabDepth,activeWidth=s.targetHeight-2*s.offset;
    const invalid=SETTING_IDS.map($).find(el=>el.value===''||!el.checkValidity());
    if(invalid){setStatus('설정값이 허용 범위를 벗어났습니다. 입력값을 확인하세요.','error');invalid.focus();return;}
    if(activeHeight<=10||activeWidth<=10){toast('최종 크기가 외곽 여유·탭보다 너무 작습니다.');return;}
    // A failed re-run must never expose stale geometry paired with a new image.
    state.geometry.mask=null;state.geometry.autoMask=null;state.geometry.whitePaths=[];state.geometry.whiteAreaMm2=0;state.geometry.metrics=null;state.editor.history=[];state.geometry.cutLoops=null;state.geometry.cutVectorInfo=null;state.job.dirty=false;state.job.busy=true;els.fileInput.disabled=true;
    setEnabled(false);els.processBtn.disabled=true;updateWhiteInfo();resetScaffoldInfo('계산 중…');setStatus('알파 마스크 정리 중…','busy');;await sleep();
    try{
      const crop=state.art.croppedCanvas;
      // Rasterise along the axis that will consume the budget (same choice the
      // ppm rule below makes on the thresholded bbox): wide artwork is built
      // to width, tall artwork to height.
      const wide=crop.width*activeHeight>crop.height*activeWidth;
      const nominalPpm=Math.min(wide?crop.width/activeWidth:crop.height/activeHeight,MAX_DPI/25.4);
      let targetPx,scaledW;
      if(wide){scaledW=Math.max(1,Math.round(activeWidth*nominalPpm));targetPx=Math.max(1,Math.round(crop.height*scaledW/crop.width));}
      else{targetPx=Math.max(1,Math.round(activeHeight*nominalPpm));scaledW=Math.max(1,Math.round(crop.width*targetPx/crop.height));}
      if(scaledW*targetPx>MAX_AREA_PX){const f=Math.sqrt(MAX_AREA_PX/(scaledW*targetPx));targetPx=Math.max(1,Math.round(targetPx*f));scaledW=Math.max(1,Math.round(scaledW*f));}
      const scaled=document.createElement('canvas');scaled.width=scaledW;scaled.height=targetPx;scaled.getContext('2d').drawImage(crop,0,0,scaledW,targetPx);
      const scaledData=scaled.getContext('2d').getImageData(0,0,scaledW,targetPx).data,scaledMask=new Uint8Array(scaledW*targetPx);let minX=scaledW,minY=targetPx,maxX=-1,maxY=-1;
      for(let y=0;y<targetPx;y++)for(let x=0;x<scaledW;x++)if(scaledData[(y*scaledW+x)*4+3]>s.alpha){scaledMask[y*scaledW+x]=1;if(x<minX)minX=x;if(x>maxX)maxX=x;if(y<minY)minY=y;if(y>maxY)maxY=y;}
      if(maxY<minY)throw new Error('알파 임계값보다 높은 전경 픽셀이 없습니다.');
      const activePxH=maxY-minY+1,activePxW=maxX-minX+1;
      // Long-side rule on the thresholded bbox: the ppm that keeps BOTH
      // budgets, so the binding axis lands exactly on its budget and the
      // final cut's long side equals the requested size.
      const ppm=Math.max(activePxW/activeWidth,activePxH/activeHeight);
      const scaledCleaned=removeSmall(scaledMask,scaledW,targetPx,ppm,s.speck);
      if(!scaledCleaned.kept)throw new Error('작은 조각 제거 후 남은 알파 영역이 없습니다. 제거 기준을 낮춰 주세요.');
      const cleanStats=stats(scaledCleaned.mask,scaledW,targetPx);
      // Leave enough room even when a fixed tab is wider than a narrow body,
      // or when an asymmetric silhouette puts its center near an image edge.
      const possibleOutlineWidth=(maxX-minX+1)/ppm+2*(s.offset+s.webWidth/2)+4/ppm;
      const possibleScaffold=ScaffoldRules.chooseWidth(possibleOutlineWidth).scaffoldWidthMm;
      const safety=s.offset+s.webWidth/2+1;
      const padX=Math.ceil(Math.max(PAD_MM,Math.max(s.tabWidth,possibleScaffold)/2+safety)*ppm);
      // A removed island can make the retained product much shorter than the
      // original crop. Reserve room ABOVE its bottom for the whole triangle.
      const triangleAboveCrop=Math.max(0,25*Math.sqrt(3)-(cleanStats.maxY+1)/ppm);
      const padY=Math.ceil(Math.max(PAD_MM,s.offset+s.webWidth/2+s.tabDepth+1,triangleAboveCrop+safety)*ppm);
      const w=scaledW+padX*2,h=targetPx+padY*2;
      const art=document.createElement('canvas');art.width=w;art.height=h;art.getContext('2d').drawImage(scaled,padX,padY);state.art.artCanvas=art;state.art.w=w;state.art.h=h;state.art.ppm=ppm;
      const cleaned={mask:new Uint8Array(w*h),removed:scaledCleaned.removed,kept:scaledCleaned.kept};
      for(let y=0;y<targetPx;y++)cleaned.mask.set(scaledCleaned.mask.subarray(y*scaledW,(y+1)*scaledW),(y+padY)*w+padX);
      // Unlike the cut silhouette, the white spot retains transparent holes.
      setStatus('화이트 0.3mm 침식 + 0.15mm 오프닝 벡터화 중…','busy');await sleep();
      state.geometry.whitePaths=makeWhitePaths(cleaned.mask,w,h,ppm,WHITE_CHOKE_MM,WHITE_OPEN_MM);
      state.geometry.whiteAreaMm2=pathsArea(state.geometry.whitePaths)/(ppm*ppm);
      const filled=fillHoles(cleaned.mask,w,h);state.geometry.artMask=filled.mask;
      ;setStatus('외곽 오프셋 및 목 연결 감지…','busy');await sleep();
      let outline=dilate(state.geometry.artMask,w,h,s.offset*ppm);const beforeWebs=outline.slice();
      const neck=detectNecks(outline,w,h,ppm,s.webWidth);outline=neck.mask;
      ;setStatus('스캐폴드 폭 계산 및 조각 선별 중…','busy');await sleep();
      const baseStats=stats(outline,w,h);if(baseStats.area===0)throw new Error('실루엣 마스크가 비었습니다.');
      // W is the full bounding width AFTER offset and neck reinforcement but
      // BEFORE the scaffold Boolean, gap-fill and tab are applied.
      const scaffold=ScaffoldRules.chooseWidth(baseStats.width/ppm),scaffoldWidth=scaffold.scaffoldWidthMm;
      const scaffoldMask=scaffold.shape==='triangle'
        ?ScaffoldRules.roundedTriangleMask(w,h,baseStats.cx,baseStats.maxY+1,ppm,scaffold.nominalDimensionMm,scaffold.cornerRadiusMm)
        :roundedRectMask(w,h,baseStats.cx,baseStats.minY,baseStats.maxY,scaffoldWidth*ppm,scaffold.cornerRadiusMm*ppm);
      const scaffoldStats=stats(scaffoldMask,w,h);
      const upperEnd=baseStats.minY+(baseStats.height/3);
      const selection=ScaffoldRules.selectFragments(outline,scaffoldMask,w,h,upperEnd);
      const scaffoldUnion=selection.mask;let keptCells=selection.kept;const droppedCells=selection.dropped;
      const gapRadius=(s.gap/2)*ppm;let closed=scaffoldUnion;if(s.gap>0)closed=closing(scaffoldUnion,w,h,gapRadius);
      let gapPixels=0;for(let i=0;i<closed.length;i++)if(closed[i]&&!scaffoldUnion[i])gapPixels++;
      const blend=localJunctionBlend(closed,w,h,ppm,baseStats.cx,baseStats.minY,baseStats.maxY,scaffoldWidth);
      // The contact bar is gone by user decision: the tab hangs directly off the
      // silhouette bottom row. Degenerate artwork (a bottom row that does not
      // cover the tab width) gets the smallest rescue ladder instead of a
      // two-piece cut: raise the tab into the silhouette pixel by pixel, and
      // only as a last resort restore the 1 px bridge row, flagged in metrics.
      // Isolated islands elsewhere in the mask are legal, so the test is "does
      // the tab component reach the silhouette", not "one component total".
      let tabTopPx=baseStats.maxY,barFallback=false;
      let withTab=addTab(blend.mask,w,h,baseStats.cx/ppm,tabTopPx/ppm,ppm,s);
      const tabAttached=(m,topRow)=>{const cxp=Math.min(w-1,Math.max(0,Math.round(baseStats.cx)));const start=Math.min(h-1,topRow+1)*w+cxp;if(!m[start])return false;const seen=new Uint8Array(w*h);const q=[start];seen[start]=1;for(let qi=0;qi<q.length;qi++){const p=q[qi],x=p%w,y=(p-x)/w;if(y<topRow)return true;const nb=[x>0?p-1:-1,x<w-1?p+1:-1,y>0?p-w:-1,y<h-1?p+w:-1];for(const n2 of nb){if(n2>=0&&m[n2]&&!seen[n2]){seen[n2]=1;q.push(n2);}}}return false;};
      const tabPixels=(m)=>{let n=0;for(let q=0;q<m.length;q++)if(m[q]&&!blend.mask[q])n++;return n;};
      let attached=tabPixels(withTab)===0||tabAttached(withTab,tabTopPx);
      for(let k=1;k<=Math.max(1,Math.round(s.tabDepth*ppm))&&!attached;k++){
        tabTopPx=baseStats.maxY-k;
        withTab=addTab(blend.mask,w,h,baseStats.cx/ppm,tabTopPx/ppm,ppm,s);
        attached=tabPixels(withTab)===0||tabAttached(withTab,tabTopPx);
      }
      if(!attached){
        barFallback=true;tabTopPx=baseStats.maxY;
        const bridge=roundedRectMask(w,h,baseStats.cx,baseStats.maxY,baseStats.maxY+1,scaffoldWidth*ppm,Math.min(0.5,scaffold.cornerRadiusMm)*ppm);
        for(let i2=0;i2<bridge.length;i2++)if(bridge[i2]&&!withTab[i2])withTab[i2]=1;
        withTab=addTab(withTab,w,h,baseStats.cx/ppm,(baseStats.maxY+1)/ppm,ppm,s);
        attached=tabPixels(withTab)===0||tabAttached(withTab,baseStats.maxY+1);
        if(!attached)throw new Error('탭이 본체와 분리되었습니다: 실루엣 밑변이 탭 폭('+s.tabWidth+'mm)을 덮지 않습니다. 탭 폭을 줄이거나 실루엣을 확인하세요.');
      }
      // Plan B cut contour: the silhouette (offset/neck stage, BEFORE scaffold
      // and tab) is simplified with RDP at a physical mm tolerance, and the
      // scaffold and tab are emitted as analytic parametric polygons,
      // so the exported cut no longer carries the 1 px mask staircase. The
      // raster mask above still drives rendering, the white spot and metrics.
      state.geometry.cutLoops=null;state.geometry.cutVectorInfo=null;
      let outlineLoopsMmDbg=null;
      try{
        const outlineLoopsMm=boundaryLoops(outline,w,h).map(lp=>lp.map(p=>[p[0]/ppm,p[1]/ppm]));
        outlineLoopsMmDbg=outlineLoopsMm;
        state.geometry.cutCfg={outlineLoopsMm,cxMm:baseStats.cx/ppm,topMm:baseStats.minY/ppm,bottomMm:(baseStats.maxY+1)/ppm,tabTopMm:tabTopPx/ppm,barRectMm:barFallback?{top:baseStats.maxY/ppm,bottom:(baseStats.maxY+1)/ppm}:null,upperEndMm:upperEnd/ppm,
          scaffold:{shape:scaffold.shape,scaffoldWidthMm:scaffoldWidth,nominalDimensionMm:scaffold.nominalDimensionMm,cornerRadiusMm:scaffold.cornerRadiusMm},
          gapMm:s.gap,speckMm2:s.speck,tab:{width:s.tabWidth,depth:s.tabDepth,taper:s.taper,tipR:s.tipR},
          closingPatches:s.gap>0?rasterPatchLoopsMm(closed,scaffoldUnion,w,h,ppm):[],blendPatches:rasterPatchLoopsMm(blend.mask,closed,w,h,ppm),
          fitTolMm:CutVector.FIT_TOL_MM,fitCornerTurn:CutVector.FIT_CORNER_TURN};const vec=CutVector.buildCutVector(state.geometry.cutCfg,ClipperLib);
        if(vec.loops.length){state.geometry.cutLoops=vec.loops.map(lp=>lp.map(p=>p[0]==='C'?['C',p[1]*ppm,p[2]*ppm,p[3]*ppm,p[4]*ppm,p[5]*ppm,p[6]*ppm]:[p[0]*ppm,p[1]*ppm]));
          const st=CutVector.loopStats(state.geometry.cutLoops);state.geometry.cutVectorInfo={points:st.anchors,curves:st.curves,tracePoints:outlineLoopsMm.reduce((a,l)=>a+l.length,0),keptCells:vec.keptCells,droppedCells:vec.droppedCells};state.geometry.prefitLoops=vec.prefit||null;}
      }catch(err){console.warn('벡터 칼선 생성 실패 — 래스터 트레이스로 대체합니다:',err);}
      const cleanedFinal=removeSmall(withTab,w,h,ppm,s.speck).mask;const finalFilled=fillHoles(cleanedFinal,w,h);state.geometry.mask=finalFilled.mask;state.geometry.autoMask=state.geometry.mask.slice();state.editor.history=[];
      const webAdded=beforeWebs.reduce((a,v,i)=>a+((!v&&outline[i])?1:0),0)/(ppm*ppm);
      state.geometry.metrics={source:state.job.sourceName,activeArtworkHeightMm:activePxH/ppm,activeArtworkWidthMm:activePxW/ppm,pixelsPerMm:ppm,globalOuterOffsetMm:s.offset,targetOverallCutSizeMm:s.targetHeight,longSideRule:true,
        actualCutSizeMm:null,componentsRemoved:cleaned.removed,componentsKept:cleaned.kept,initialHolesFilled:filled.holes,whiteChokeMm:WHITE_CHOKE_MM,whiteOpenMm:WHITE_OPEN_MM,whiteAreaMm2:state.geometry.whiteAreaMm2,whiteAlphaThreshold:s.alpha,whiteMinIslandAreaMm2:s.speck,whiteHolesPreserved:true,neckCoreCount:neck.cores,
        detectedWebCount:neck.webs.length,detectedWebs:neck.webs.map(x=>({...x,fromPx:x.fromPx.map(v=>v/ppm),toPx:x.toPx.map(v=>v/ppm)})),neckWebAddedAreaMm2:webAdded,
        outlineWidthBeforeScaffoldMm:scaffold.outlineWidthMm,outlineHeightBeforeScaffoldMm:baseStats.height/ppm,scaffoldWidthMm:scaffoldWidth,scaffoldHeightMm:scaffold.triangle?scaffold.triangle.roundedHeightMm:baseStats.height/ppm,scaffoldMaskSizeMm:[scaffoldStats.width/ppm,scaffoldStats.height/ppm],scaffoldNominalDimensionMm:scaffold.nominalDimensionMm,scaffoldCornerRadiusMm:scaffold.cornerRadiusMm,scaffoldTriangle:scaffold.triangle,scaffoldShape:scaffold.shape,scaffoldTier:scaffold.tier,tabWiderThanScaffold:s.tabWidth>scaffoldWidth,tabWiderThanOutline:s.tabWidth>scaffold.outlineWidthMm,deletedUpperThirdCells:droppedCells,retainedCells:keptCells,gapFillThresholdMm:s.gap,gapFillAreaMm2:gapPixels/(ppm*ppm),tabAttachRaiseMm:(baseStats.maxY-tabTopPx)/ppm,tabAttachBarFallback:barFallback,
        junctionBlendCount:blend.junctions,cutVectorized:!!state.geometry.cutLoops,cutSimplifyTolMm:typeof CutVector!=='undefined'?CutVector.SIMPLIFY_TOL_MM:null,cutVectorPoints:state.geometry.cutVectorInfo?state.geometry.cutVectorInfo.points:null,cutVectorCurves:state.geometry.cutVectorInfo?state.geometry.cutVectorInfo.curves:null,cutFitTolMm:typeof CutVector!=='undefined'?CutVector.FIT_TOL_MM:null,cutTracePointsBefore:state.geometry.cutVectorInfo?state.geometry.cutVectorInfo.tracePoints:null,tabWidthMm:s.tabWidth,tabDepthMm:s.tabDepth,tabTaperMm:s.taper,tabTipRadiusMm:s.tipR,tabRootRadiusMm:CutVector.tabRootParams(s.tabDepth,s.tabWidth,s.taper,s.tipR,CutVector.TAB_ROOT_RADIUS_MM).r,finalHolesFilled:finalFilled.holes};
      // Debug-only stage snapshot for pipeline reports (?debug=1): raw mask of
      // every conversion step plus the fitted vector loops in pixel coords.
      try{if(location.search.includes('debug=1'))window.__stages={w,h,ppm,trace:outlineLoopsMmDbg,prefit:state.geometry.prefitLoops,cutCfg:state.geometry.cutCfg,cleaned:cleaned.mask,outline:outline,scaffold:scaffoldMask,sel:selection.mask,closed:closed,blend:blend.mask,withTab:withTab,final:finalFilled.mask,vec:state.geometry.cutLoops,info:state.geometry.cutVectorInfo};}catch(_){ }
      state.art.overlayCanvas=document.createElement('canvas');state.art.overlayCanvas.width=w;state.art.overlayCanvas.height=h;
      state.job.dirty=JSON.stringify(s)!==JSON.stringify(settings());
      ;render();refreshMetrics();renderNestItemList();setEnabled(true);els.undoBtn.disabled=true;els.processBtn.disabled=false;$('workflowStep3').disabled=false;$('workflowStep4').disabled=false;syncTintSlider();updateWhiteInfo();updateScaffoldInfo(scaffold,s.tabWidth,keptCells,droppedCells);
      if(state.job.dirty){markPipelineDirty();}else if(!state.geometry.whitePaths.length){setStatus('화이트 영역이 없습니다. 제거 기준과 침식 후 형상을 확인하세요.','error');}
      else{setStatus('처리 완료 · 브러시/지우개로 직접 수정할 수 있습니다.');}toast('파이프라인 완료');
    }catch(err){console.error(err);resetScaffoldInfo('계산 실패');setStatus('오류: '+(err.message||err),'error');els.processBtn.disabled=false;setEnabled(!!state.geometry.mask);}
    finally{state.job.busy=false;els.fileInput.disabled=false;}
  }

  function maskStats(){if(!state.geometry.mask)return null;const s=stats(state.geometry.mask,state.art.w,state.art.h),cc=components(state.geometry.mask,state.art.w,state.art.h,0,false);const noHoles=fillHoles(state.geometry.mask,state.art.w,state.art.h);let holes=0;for(let i=0;i<state.geometry.mask.length;i++)if(noHoles.mask[i]&&!state.geometry.mask[i])holes++;return {...s,components:cc.items.length,holes};}
  function refreshMetrics(){if(!state.geometry.mask)return;const m=maskStats(),ppm=state.art.ppm,actualH=m.height/ppm,actualW=m.width/ppm;state.geometry.metrics.actualCutSizeMm=[actualW,actualH];const noFragments=state.geometry.metrics.retainedCells===0;const pass=m.components===1&&m.holes===0&&!state.geometry.metrics.tabWiderThanScaffold&&!noFragments;els.metricStatus.textContent=pass?'PASS':'검토 필요';els.metricStatus.style.color=pass?'#15976f':'#d28524';els.metricStatus.title=noFragments?'합칠 스캐폴드 조각이 없습니다.':state.geometry.metrics.tabWiderThanScaffold?'탭이 스캐폴드보다 넓습니다. 형상을 확인하세요.':'';els.metricSize.textContent=`${actualW.toFixed(1)} × ${actualH.toFixed(1)} mm`;els.metricComponents.textContent=String(m.components);els.metricHoles.textContent=String(m.holes);els.metricWebs.textContent=String(state.geometry.metrics.detectedWebCount||0);}
  let renderQueued=false;
  
  
  
  
  
  
  
  
  
  
  function setTool(tool){state.editor.tool=tool;els.brushTool.classList.toggle('active',tool==='brush');els.eraserTool.classList.toggle('active',tool==='eraser');render();}





  
  function resetScaffoldInfo(label='처리 후 계산'){
    els.scaffoldWidth.textContent=label;els.scaffoldMeta.textContent='오프셋·보강 후 아웃라인 폭에 따라 결정';
    els.tabWarning.textContent='';els.tabWarning.classList.add('hidden');
  }
  function updateScaffoldInfo(scaffold,tabWidth,keptCells,droppedCells){
    const f=n=>Number(n.toFixed(2)).toString(),triangle=scaffold.shape==='triangle';
    els.scaffoldWidth.textContent=triangle?'기준 변 50 mm':'폭 50 mm';
    els.scaffoldMeta.textContent=`아웃라인 ${f(scaffold.outlineWidthMm)} mm · ${triangle?'둥근 정삼각형':'둥근 사각형'} · R1`;
    const warnings=[];
    if(triangle)warnings.push(`삼각형은 둥글리기 전 한 변 50mm, R1 적용 후 최대 폭 약 ${f(scaffold.scaffoldWidthMm)}mm입니다.`);
    if(triangle&&scaffold.scaffoldWidthMm>scaffold.outlineWidthMm)warnings.push('스캐폴드가 본품보다 넓습니다.');
    const shapeName=triangle?'삼각형':'사각형';
    if(keptCells===0&&droppedCells>0)warnings.push(`상단 1/3 규칙에 따라 ${shapeName} 조각이 남지 않아 스캐폴드가 추가되지 않았습니다.`);
    else if(keptCells===0)warnings.push(`${shapeName}이 본품 안에 포함되어 별도로 합칠 바깥 조각이 없습니다.`);
    else if(droppedCells>0)warnings.push(`상단 1/3에 닿는 조각 ${droppedCells}개를 제외하고 ${keptCells}개를 합쳤습니다.`);
    if(tabWidth>scaffold.scaffoldWidthMm){
      const extra=tabWidth>scaffold.outlineWidthMm?' 본품 아웃라인보다도 넓습니다.':'';
      warnings.push(`탭 폭 ${f(tabWidth)}mm가 스캐폴드 외형 폭 ${f(scaffold.scaffoldWidthMm)}mm보다 넓습니다.${extra} 탭 폭은 변경하지 않았습니다.`);
    }
    if(warnings.length){els.tabWarning.textContent=warnings.join(' ');els.tabWarning.classList.remove('hidden');}
    else{els.tabWarning.textContent='';els.tabWarning.classList.add('hidden');}
  }
  function markPipelineDirty(){
    if(!state.geometry.mask)return;const was=state.job.dirty;state.job.dirty=true;resetScaffoldInfo('다시 실행 필요');[els.pdfBtn,els.svgBtn,els.pngBtn,els.jsonBtn].forEach(x=>x.disabled=true);
    setStatus('파이프라인 설정이 변경되었습니다. 다시 실행한 뒤 내보내세요.','error');
    // An edited design drops out of the nest list (it is no longer exportable),
    // so the row has to go the moment the flag flips — not on every keystroke.
    if(!was)renderNestItemList();
  }
  
  
  // White ink tint. 100% is a full opaque plate; lower values lay down a
  // translucent white, which the /Separation component carries directly.
  // The work list (batchStore records) owns one white density per item: the
  // record's whiteTint field. The edit-toolbar slider edits the active item's
  // value; items without a record yet (and single mode) use tintDefault.
  
  
  
  // The slider lives in the edit UI and always edits exactly one work object:
  // the active batch record, or the single-job default when there is no list.
  
  

  

  function shiftPaths(paths,b){return CutVector.shiftLoops(paths,-b.left,-b.top);}
  // Vector cut contour when the mask is untouched by the brush; painting always
  // falls back to tracing the edited mask so edits export exactly as drawn.
  function cutLoopsOrTrace(mask,w,h){if(state.geometry.cutLoops&&state.editor.history.length===0&&mask===state.geometry.mask&&w===state.art.w&&h===state.art.h&&!location.search.includes('vec=0'))return state.geometry.cutLoops;return boundaryLoops(mask,w,h);}
  // Vectorize only the pixels a raster morphology ADDED (closing gap fills and
  // junction-blend slivers) so the vector chain matches the shipped mask
  // behaviour exactly, including its pixel-centred fill threshold.

  
  
  
  function exportJson(){if(!state.geometry.mask||state.job.dirty)return;const current=maskStats();const {white,cut}=rawSpotNames();const report={...state.geometry.metrics,source:state.job.sourceName,actualCutSizeMm:[current.width/state.art.ppm,current.height/state.art.ppm],connectedComponents:current.components,internalHoles:current.holes,manualEdits:state.editor.history.length>0,whiteSpotName:white,cutSpotName:cut,clientOnly:true};download(filenameStem(els.outputName.value)+'.json',new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));}


  async function importFinishedPdfs(files){
    if(!files||!files.length)return;
    for(const file of files){
      if(!/\.pdf$/i.test(file.name)&&file.type!=='application/pdf'){toast(`${file.name}: PDF가 아닙니다.`);continue;}
      setStatus(`${file.name} 읽는 중…`,'busy');
      try{
        const buffer=await file.arrayBuffer();
        const item=await window.OutlinePdfImport.toNestingItem(buffer,{name:filenameStem(file.name),pixelsPerMm:'native'});
        // Drop the full-res canvas as soon as the compressed plates exist: a
        // 1440 dpi piece owns ~180 MB of canvas and a sheet job stacks one per
        // design. The thumbnail keeps the preview and the manual editor fed.
        setStatus(`${file.name} 플레이트 인코딩 중…`,'busy');
        // The visible image is the painted matte, and source plates can sit a
        // touch proud of it; keep the white inside what actually prints.
        const refined=refineWhiteToAlpha(item);
        if(refined)item.whitePaths=refined;
        item.pixels=await OutlinePDF.encodeArtwork(item.artwork,item.width,item.height);
        item.thumb=thumbnailDataUrl(item.artwork,320);
        item.artwork=null;
        pdfNestingItems.push({...item,fileName:file.name,importedAt:Date.now(),qtyKey:`pdf:${++nestKeySeed}`});
        setStatus(`${file.name} 추가됨 · ${item.widthMm.toFixed(1)} × ${item.heightMm.toFixed(1)} mm · ${Math.round(item.pixelsPerMm*25.4)} dpi`);
      }catch(e){
        console.error(e);
        pdfNestingItems.push({name:filenameStem(file.name),error:e.message,fileName:file.name,qtyKey:`pdf:${++nestKeySeed}`});
        setStatus(`${file.name} 실패: ${e.message}`,'error');
      }
    }
    renderPdfImportList();
  }
  function renderPdfImportList(){
    const count=$('pdfImportCount');
    if(count){
      const ok=pdfNestingItems.filter(i=>!i.error).length,bad=pdfNestingItems.filter(i=>i.error).length;
      count.textContent=`${ok}개${bad?` · 실패 ${bad}`:''}`;
    }
    renderNestItemList();
  }
  // ------------------------------------------------------------ nest item list
  // One row per design that could go on a sheet, each with the number of pieces
  // the operator wants. Descriptors stay cheap on purpose: sizes come from what
  // the pipeline already measured, so listing a hundred designs never decodes a
  // hundred canvases. Thumbnails are filled in afterwards, and only for small
  // jobs — a big batch keeps its memory instead of getting pretty rows.
  function qtyFor(key){const v=nestQty.get(key);return Number.isFinite(v)?v:1;}
  function clampQty(value){const n=Math.floor(Number(value));if(!Number.isFinite(n)||n<0)return 0;return Math.min(MAX_NEST_QTY,n);}
  function batchDescriptors(){
    if(batchFiles.length<=1)return [];
    const rows=[];
    for(let i=0;i<batchFiles.length;i++){
      const key=`batch:${i}`,r=batchStore.ref(i);
      if(!r||!r.maskRle){
        // A finished design is only written back on a tab switch or a nest run,
        // so the active slot still deserves a row while it lives on the canvas.
        if(i===batchStore.active&&state.geometry.mask&&!state.job.dirty){
          const mm=state.geometry.metrics&&state.geometry.metrics.actualCutSizeMm;
          rows.push({qtyKey:key,name:filenameStem(els.outputName.value||batchFiles[i]?.name||`item-${i+1}`),source:'변환',widthMm:mm?mm[0]:null,heightMm:mm?mm[1]:null,slot:i,live:true});
        }
        continue;
      }
      const mm=r.cutBoxMm||(r.metrics&&r.metrics.actualCutSizeMm)||null;
      rows.push({qtyKey:key,name:filenameStem(r.outputName||r.name||batchFiles[i]?.name||`item-${i+1}`),source:'변환',widthMm:mm?mm[0]:null,heightMm:mm?mm[1]:null,slot:i});
    }
    return rows;
  }
  let liveDescCache=null,liveDescStamp=null;
  function liveDescriptor(){
    if(batchFiles.length>1||!state.geometry.mask||state.job.dirty)return null;
    const stamp=[state.job.loadVersion,state.art.w,state.art.h,state.editor.history.length,els.outputName.value,batchStore.writes].join('|');
    if(liveDescCache&&liveDescStamp===stamp)return liveDescCache;
    const mm=state.geometry.metrics&&state.geometry.metrics.actualCutSizeMm;
    let thumb=null;
    try{thumb=thumbnailDataUrl(cropCanvas(state.art.artCanvas,exportCrop()),160);}catch(_){thumb=null;}
    liveDescCache={qtyKey:'live',name:filenameStem(els.outputName.value||state.job.sourceName||'디자인'),source:'변환',widthMm:mm?mm[0]:null,heightMm:mm?mm[1]:null,thumb};
    liveDescStamp=stamp;
    return liveDescCache;
  }
  function nestRowHtml(r){
    if(r.error){
      return `<li class="nest-item-row err" data-key="${escapeHtml(r.qtyKey)}"><span class="item-thumb-empty"></span>`
        +`<span class="item-main"><b class="item-name">${escapeHtml(r.name)}</b><span class="item-meta">${escapeHtml(r.error)}</span></span></li>`;
    }
    const q=qtyFor(r.qtyKey);
    const size=r.widthMm>0&&r.heightMm>0?`${r.widthMm.toFixed(1)} × ${r.heightMm.toFixed(1)} mm`:'처리 결과 대기';
    const thumb=r.thumb?`<img class="item-thumb" src="${r.thumb}" alt="" />`:'<span class="item-thumb-empty"></span>';
    return `<li class="nest-item-row${q?'':' qty-off'}" data-key="${escapeHtml(r.qtyKey)}">${thumb}`
      +`<span class="item-main"><b class="item-name">${escapeHtml(r.name)}</b>`
      +`<span class="item-meta"><span class="item-src">${escapeHtml(r.source)}</span>${size}</span></span>`
      +`<span class="item-qty"><button type="button" class="ghost-button small qty-step" data-step="-1" title="1 줄이기">−</button>`
      +`<input class="qty-input" type="number" min="0" max="${MAX_NEST_QTY}" step="1" value="${q}" aria-label="${escapeHtml(r.name)} 수량" />`
      +`<button type="button" class="ghost-button small qty-step" data-step="1" title="1 늘리기">+</button>`
      +(r.removable?'<button type="button" class="ghost-button small danger item-remove" title="목록에서 빼기">×</button>':'')
      +`</span></li>`;
  }
  function updateNestJobCount(){
    const el=$('nestJobCount');if(!el)return;
    const designs=nestDesigns.filter(r=>!r.error);
    if(!designs.length){el.textContent='';return;}
    const total=designs.reduce((a,r)=>a+qtyFor(r.qtyKey),0);
    const used=designs.filter(r=>qtyFor(r.qtyKey)>0).length;
    el.textContent=used===designs.length?`디자인 ${designs.length}종 · ${total}개`:`디자인 ${designs.length}종 중 ${used}종 · ${total}개`;
  }
  function paintNestList(){
    const list=$('nestItemList');if(!list)return;
    list.innerHTML=nestDesigns.length?nestDesigns.map(nestRowHtml).join('')
      :'<li class="nest-item-empty">아직 대상이 없습니다. 이미지를 변환하거나 완성된 PDF를 추가하세요.</li>';
    list.querySelectorAll('.nest-item-row').forEach(li=>{
      const key=li.dataset.key;if(!key)return;
      const inp=li.querySelector('.qty-input');
      // 'change' fires on blur/Enter, so typing never loses the caret; the
      // stepper buttons repaint in place instead of rebuilding the row.
      inp?.addEventListener('change',()=>setNestQty(key,inp.value));
      li.querySelectorAll('.qty-step').forEach(b=>b.addEventListener('click',()=>setNestQty(key,qtyFor(key)+(Number(b.dataset.step)||0))));
      li.querySelector('.item-remove')?.addEventListener('click',()=>removeNestPdf(key));
    });
    updateNestJobCount();
  }
  function renderNestItemList(){
    const rows=[];
    for(const it of pdfNestingItems){
      if(it.error)rows.push({qtyKey:it.qtyKey,name:it.fileName||it.name,error:it.error,source:'PDF'});
      else rows.push({qtyKey:it.qtyKey,name:it.name,source:'PDF',widthMm:it.widthMm,heightMm:it.heightMm,thumb:it.thumb,removable:true});
    }
    rows.push(...batchDescriptors());
    const live=liveDescriptor();if(live)rows.push(live);
    nestDesigns=rows;
    // A design that left the list takes its count with it.
    for(const k of [...nestQty.keys()])if(!rows.some(r=>r.qtyKey===k))nestQty.delete(k);
    paintNestList();
    void fillNestThumbs(rows).catch(e=>console.warn('nest thumbnails',e));
  }
  async function fillNestThumbs(rows){
    if(typeof createImageBitmap!=='function')return;
    const want=rows.filter(r=>r.slot!=null&&!r.live&&!r.thumb);
    if(!want.length||want.length>NEST_THUMB_LIMIT)return;
    const token=++nestThumbToken,stamp=batchStore.writes;
    for(const row of want){
      if(token!==nestThumbToken)return;
      const cacheKey=`${row.qtyKey}:${stamp}`;
      if(nestThumbCache.has(cacheKey)){row.thumb=nestThumbCache.get(cacheKey);continue;}
      const r=batchStore.ref(row.slot);
      if(!r||!r.artBlob)continue;
      try{
        const full=await canvasFromBlob(r.artBlob,r.w,r.h);
        const box=cropBoxFor(unpackMask(r.maskRle,r.pixels),r.w,r.h);
        const thumb=thumbnailDataUrl(cropCanvas(full,box),160);
        nestThumbCache.set(cacheKey,thumb);
        row.thumb=thumb;
      }catch(e){console.warn('nest thumbnail failed',row.qtyKey,e);}
    }
    if(token===nestThumbToken)paintNestList();
  }
  function setNestQty(key,value){
    const n=clampQty(value),before=qtyFor(key);
    nestQty.set(key,n);
    const list=$('nestItemList'),li=list&&list.querySelector(`[data-key="${key}"]`);
    if(li){
      const inp=li.querySelector('.qty-input');
      if(inp&&document.activeElement!==inp)inp.value=String(n);
      li.classList.toggle('qty-off',!n);
    }
    updateNestJobCount();
    if(before!==n)markNestJobDirty();
    return n;
  }
  function removeNestPdf(key){
    const at=pdfNestingItems.findIndex(i=>i.qtyKey===key);
    if(at<0)return;
    const name=pdfNestingItems[at].fileName||pdfNestingItems[at].name;
    pdfNestingItems.splice(at,1);
    nestQty.delete(key);
    renderPdfImportList();
    markNestJobDirty();
    toast(`${name}: 목록에서 뺐습니다.`);
  }
  function nestJobList(){
    return nestDesigns.map(r=>({key:r.qtyKey,name:r.name,source:r.source,widthMm:r.widthMm,heightMm:r.heightMm,qty:qtyFor(r.qtyKey),error:r.error||null}));
  }
  // A count change invalidates the sheets on screen: they were packed from the
  // old job. Say so instead of letting a stale preview be exported.
  function markNestJobDirty(){
    resetNestingPreview();
    const st=$('nestingStatus');
    if(st)st.textContent='수량이 바뀌었습니다. 자동 배치를 다시 실행하세요.';
  }
  // ---------------------------------------------------------------- sheet items
  // A nesting job collects every printable piece: imported finished PDFs and
  // the stored batch results (or the single live result when there is no list).
  async function collectNestingItems(){
    const items=[];
    for(const pdf of pdfNestingItems){
      if(pdf.error||!(pdf.artwork||pdf.pixels))continue;
      items.push(pdf);
    }
    if(batchFiles.length>1){
      if(stateBelongsToActive())await saveBatchInto(batchStore.active);
      for(let i=0;i<batchFiles.length;i++){
        const r=batchStore.get(i);if(!r||!r.maskRle)continue;
        const mask=unpackMask(r.maskRle,r.pixels),box=cropBoxFor(mask,r.w,r.h);
        const full=await canvasFromBlob(r.artBlob,r.w,r.h);
        const artwork=cropCanvas(full,box);
        const cutPaths=shiftPaths(r.cutLoops&&!(r.history&&r.history.length)?r.cutLoops:boundaryLoops(mask,r.w,r.h),box),whitePaths=shiftPaths(r.whitePaths,box);
        if(!cutPaths.length||!whitePaths.length)continue;
        // Compress once, then release the canvas: batch rows otherwise keep one
        // full-res canvas per design alive for the whole session.
        const thumb=thumbnailDataUrl(artwork,320);
        const pixels=await OutlinePDF.encodeArtwork(artwork,box.width,box.height);
        items.push({name:r.outputName||filenameStem(r.name||`item-${i+1}`),qtyKey:`batch:${i}`,artwork:null,pixels,thumb,width:box.width,height:box.height,pixelsPerMm:r.ppm,whitePaths,cutPaths,widthMm:box.width/r.ppm,heightMm:box.height/r.ppm,whiteTint:Number.isFinite(r.whiteTint)?r.whiteTint:tintDefault});
      }
    }else if(state.geometry.mask&&!state.job.dirty){
      const box=exportCrop(),artwork=cropCanvas(state.art.artCanvas,box);
      items.push({name:filenameStem(els.outputName.value),qtyKey:'live',artwork,width:box.width,height:box.height,pixelsPerMm:state.art.ppm,whitePaths:shiftPaths(state.geometry.whitePaths,box),cutPaths:shiftPaths(cutLoopsOrTrace(state.geometry.mask,state.art.w,state.art.h),box),widthMm:box.width/state.art.ppm,heightMm:box.height/state.art.ppm});
    }
    if(!items.length)throw new Error('네스팅할 대상이 없습니다. 배치를 처리하거나 완성된 PDF를 추가하세요.');
    // One design becomes as many pieces as its row asks for. Counts live in the
    // list, so the packer keeps seeing a flat job of independent items.
    const job=window.OutlineNesting.expandByQuantity(items,nestQty);
    if(!job.length)throw new Error('배치할 수량이 모두 0입니다. 목록에서 수량을 1 이상으로 올리세요.');
    return job;
  }

  const PACK_PRECISION={fast:{beamWidth:2,candidateLimit:8},thorough:{beamWidth:6,candidateLimit:40}};
  function nestingOptions(){return {
    sheetWidthMm:Number($('sheetW')?.value)||400,
    sheetHeightMm:Number($('sheetH')?.value)||300,
    marginMm:1,
    clearanceMm:Number.isFinite(Number($('sheetGap')?.value))?Number($('sheetGap').value):0.25,
    fillBases:$('nestingBaseFill')?.checked!==false,
    baseSizeMm:35,
    extraBases:Number($('extraBaseCount')?.value)||0,
    order:['size-desc','size-asc','auto'].includes($('packOrder')?.value)?$('packOrder').value:'auto',
    absorbLastSheet:$('packAbsorb')?.checked===true,
    autoTurn:$('sheetAutoTurn')?.checked!==false,
    ...(PACK_PRECISION[$('packPrecision')?.value||'standard']||{}),
  };}
  function nestingSummary(result,total){
    const pct=(result.utilization*100).toFixed(1);
    const rows=(result.rows||[]).map(r=>`${r.count}개·끝 ${r.endXMm.toFixed(1)}`).join(' / ')||'-';
    return `행 ${result.rowCount}개 [${rows}] · 배치 ${result.placements.length}/${total} · 베이스 ${result.bases.length}개 · 점유율 ${pct}% · 사용 높이 ${result.usedHeightMm.toFixed(1)} mm`;
  }
  // One line per sheet; a single sheet keeps the classic wording verbatim.
    // ------------------------------------------------------------ module context
  // The nesting view lives in shared/nest-view.js, one source for all three
  // sites. It cannot close over this file's variables, so it is handed them:
  // objects by reference, and the values that get reassigned behind accessors.
  // Functions that differ per site are reached through ctx.hooks and resolved
  // when they are called, so nothing here depends on declaration order.
  const ctx = {
    els, state, batchStore, renderState,
    vars: {
      get lastNesting(){return lastNesting;}, set lastNesting(v){lastNesting=v;},
      get nestSelection(){return nestSelection;}, set nestSelection(v){nestSelection=v;},
      get nestDrag(){return nestDrag;}, set nestDrag(v){nestDrag=v;},
      get NEST_PAD_MM(){return NEST_PAD_MM;}, set NEST_PAD_MM(v){NEST_PAD_MM=v;},
      get batchFiles(){return batchFiles;}, set batchFiles(v){batchFiles=v;},
      get batchBusy(){return batchBusy;}, set batchBusy(v){batchBusy=v;},
      get batchGeneration(){return batchGeneration;}, set batchGeneration(v){batchGeneration=v;},
      get tintDefault(){return tintDefault;}, set tintDefault(v){tintDefault=v;},
      get renderQueued(){return renderQueued;}, set renderQueued(v){renderQueued=v;},
      get toastTimer(){return toastTimer;}, set toastTimer(v){toastTimer=v;},
      get editorQueue(){return editorQueue;}, set editorQueue(v){editorQueue=v;},
    },
    // What genuinely differs per site: the pipeline each product runs, the
    // settings it reads, the way it traces a cut loop, the labels it shows.
    // Everything else is shared, and lives in shared/.
    hooks: { collectNestingItems, cutLoopsOrTrace, deleteSelectedPlacement, exportJson, exportNestingPdf, importFinishedPdfs, loadFile, markPipelineDirty, maskStats, nestPointerDown, nestingOptions, nestingSummary, previewNesting, processPipeline, refreshMetrics, renderBatchQueue, renderPdfImportList, resetNestingEdits, saveBatchInto, setExportMode, setTool, settings, shiftPaths, updateNestButtons },
    fn: {},
  };
  // Creation order does not matter. A module looks its collaborators up in
  // ctx.fn when it calls them, not when it is created, so no module has to know
  // which other module a function ended up in.
  window.OutlineNestView.create(ctx);
  window.OutlineUiShell.create(ctx);
  window.OutlineWhiteTint.create(ctx);
  window.OutlineCanvasEditor.create(ctx);
  window.OutlineBatchRouting.create(ctx);
  window.OutlineExportFile.create(ctx);
  // One destructuring, so every call site below keeps the name it always had.
  const {
    drawNestingPreview,
    hitTestNest,
    markNestEdited,
    nestPointerMove,
    nestPointerUp,
    nestingSheetRect,
    nestingStatusText,
    selectedPlacement,
    selectionSheet,
    sheetAt,
    activeSheet,
    svgPointToMm,
    escapeHtml,
    setEnabled,
    setStatus,
    settingsKey,
    toast,
    activeTintPercent,
    rawSpotNames,
    spotNames,
    syncTintSlider,
    updateTintScope,
    updateWhiteInfo,
    updateWhiteTintLabel,
    drawBrushSegment,
    eventPoint,
    pointerDown,
    pointerMove,
    pointerUp,
    render,
    resetEdits,
    saveHistory,
    scheduleRender,
    undo,
    processBatch,
    restoreBatchItem,
    selectBatchItem,
    stateBelongsToActive,
    activeRecord,
    withEditor,
    exportCrop,
    exportPdf,
    exportPng,
    exportSvg,
  } = ctx.fn;

  async function previewNesting(){
    const status=$('nestingStatus'),info=$('nestSummaryText');
    try{
      setStatus('네스팅 배치 계산 중…','busy');
      const items=await collectNestingItems();
      const opt=nestingOptions();
      const job=packJobForSize(items,opt);
      const packed=job.packed;
      if(!packed.sheets.length)throw new Error('시트에 배치할 수 있는 이미지가 없습니다.');
      const baseGeometry=window.OutlineNestingGeometry.createBaseGeometry(Number($('baseTolerance')?.value??0.3));
      lastNesting={
        sheets:packed.sheets.map(s=>({...s,edited:false,baseGeometry,size:{w:job.w,h:job.h},
          labels:s.subset.map(it=>it.name),
          thumbnails:s.subset.map(it=>it.thumb||thumbnailDataUrl(it.artwork,160))})),
        unplaced:packed.unplaced,active:0
      };
      nestSelection=null;nestDrag=null;
      $('nestEditStep')?.removeAttribute('hidden');
      info.textContent=`${job.w} × ${job.h} mm${job.turned?' · 대지 회전 적용':''}`+(packed.sheets.length>1?` · 시트 ${packed.sheets.length}개`:'');
      drawNestingPreview();
      const text=nestingStatusText(packed);
      status.textContent=text;
      setStatus('네스팅 미리보기 완료 · '+text);
    }catch(e){console.error(e);status.textContent='네스팅 미리보기 실패: '+e.message;toast(e.message);}
  }
  // ---------------------------------------------------- sheet size comparison
  // The sheet size stays the operator's call and the default stays 400x300, but
  // "which sheet wastes less" is a measurement, not a taste. Pack the very job
  // against a few candidate sheets - the house default, whatever is typed in,
  // and each turned the other way - and let the table recommend: no unplaced
  // pieces, then fewest sheets, then the largest share of the sheet covered by
  // product. Bases are leftover-space by-product, so they do not score.
  let lastCompare=null;
  function compareCandidates(base){
    const cands=[];
    const push=(w,h,tag,rotated,isDefault)=>{
      w=Math.round(w);h=Math.round(h);
      if(!(w>0&&h>0)||cands.some(c=>c.w===w&&c.h===h))return;
      cands.push({w,h,tag,rotated:!!rotated,isDefault:!!isDefault});
    };
    push(400,300,'기본',false,true);
    push(base.sheetWidthMm,base.sheetHeightMm,'입력');
    push(300,400,'기본 회전',true);
    push(base.sheetHeightMm,base.sheetWidthMm,'입력 회전',true);
    return cands;
  }
  // Ties are broken towards the sheet the press already knows: unturned first,
  // house default next. Pack time is last on purpose — it is measurement noise.
  // A rectangular sheet can be fed either way up, and for portrait sheets the
  // turn is worth a whole sheet: 24 pieces of the six standees on 300x200 pack
  // to six sheets unturned but five turned (sweep: 8 sizes x 3 job sizes x 18
  // configs; every other cell was already optimal as typed). The auto
  // path therefore tries both orientations of the very same sheet and keeps
  // the better one - fewer unplaced, fewer sheets, then coverage ahead by at
  // least a point. A tie, or a hair, keeps the orientation the operator typed.
  const TURN_COV_MARGIN=0.01;
  function jobScore(packed,w,h){
    const placed=packed.sheets.reduce((a,sh)=>a+sh.result.placements.length,0);
    const area=packed.sheets.reduce((a,sh)=>a+sh.result.placements.reduce((x,pl)=>x+pl.widthMm*pl.heightMm,0),0);
    return {unplaced:packed.unplaced.length,sheets:packed.sheets.length,placed,cov:packed.sheets.length?area/(packed.sheets.length*w*h):0};
  }
  function packJobForSize(items,opts){
    const plain=window.OutlineNesting.packSheets(items,opts);
    if(opts.autoTurn===false)return {packed:plain,turned:false,w:opts.sheetWidthMm,h:opts.sheetHeightMm};
    const turned=window.OutlineNesting.packSheets(items,{...opts,sheetWidthMm:opts.sheetHeightMm,sheetHeightMm:opts.sheetWidthMm});
    const a=jobScore(plain,opts.sheetWidthMm,opts.sheetHeightMm);
    const b=jobScore(turned,opts.sheetHeightMm,opts.sheetWidthMm);
    // Lexicographic, like the comparison table: unplaced first, then sheets,
    // then coverage. Comparing sheet counts on its own lets a turn that places
    // NOTHING win, because an empty pack reports zero sheets - a 60x70 keyring
    // sheet turned to 70x60 fits no 65 mm blank at all and was chosen over the
    // typed frame that placed all six.
    const turnWins=b.unplaced<a.unplaced
      ||(b.unplaced===a.unplaced&&(b.sheets<a.sheets
        ||(b.sheets===a.sheets&&b.cov>=a.cov+TURN_COV_MARGIN)));
    return turnWins?{packed:turned,turned:true,w:opts.sheetHeightMm,h:opts.sheetWidthMm}
      :{packed:plain,turned:false,w:opts.sheetWidthMm,h:opts.sheetHeightMm};
  }
  function compareRank(r){return [r.unplaced>0?1:0,r.unplaced,r.sheets,-r.coverage,r.rotated?1:0,r.isDefault?0:1,r.ms];}
  async function compareSheetSizes(){
    const box=$('nestCompareBox'),btn=$('nestCompareBtn');
    try{
      setStatus('대지 후보 비교 계산 중…','busy');
      if(btn)btn.disabled=true;
      const items=await collectNestingItems();
      const base=nestingOptions();
      const rows=[];
      for(const c of compareCandidates(base)){
        const t0=performance.now();
        const packed=window.OutlineNesting.packSheets(items,{...base,autoTurn:false,sheetWidthMm:c.w,sheetHeightMm:c.h});
        const ms=performance.now()-t0;
        const placed=packed.sheets.reduce((a,sh)=>a+sh.result.placements.length,0);
        const bases=packed.sheets.reduce((a,sh)=>a+sh.result.bases.length,0);
        const itemArea=packed.sheets.reduce((a,sh)=>a+sh.result.placements.reduce((x,p)=>x+p.widthMm*p.heightMm,0),0);
        rows.push({...c,sheets:packed.sheets.length,placed,total:items.length,bases,ms,
          unplaced:packed.unplaced.length,
          coverage:packed.sheets.length?itemArea/(packed.sheets.length*c.w*c.h):0});
      }
      const best=[...rows].sort((a,b)=>{const ra=compareRank(a),rb=compareRank(b);
        for(let i=0;i<ra.length;i++){if(ra[i]!==rb[i])return ra[i]-rb[i];}})[0];
      lastCompare={rows,best,applied:null};
      paintCompareTable();
      const line=`대지 비교 완료 · 추천 ${best.w}×${best.h} mm · 시트 ${best.sheets}개`;
      setStatus(line);
      const nestLine=$('nestingStatus');
      if(nestLine)nestLine.textContent=line;
    }catch(e){
      console.error(e);
      lastCompare=null;
      if(box)box.hidden=true;
      toast(e.message||String(e));
    }finally{if(btn)btn.disabled=false;}
  }
  function paintCompareTable(){
    const box=$('nestCompareBox');if(!box||!lastCompare)return;
    const {rows,best,applied}=lastCompare;
    box.hidden=false;
    box.innerHTML='<table class="cmp-table"><thead><tr><th>대지 (mm)</th><th>시트</th><th>배치</th><th>커버리지</th><th>베이스</th><th>시간</th><th></th></tr></thead><tbody>'
      +rows.map(r=>{
        const isBest=best&&r.w===best.w&&r.h===best.h;
        return `<tr class="cmp-row${isBest?' cmp-row-best':''}">`
          +`<td>${r.w} × ${r.h}<span class="cmp-tag">${escapeHtml(r.tag)}</span>${isBest?'<span class="cmp-best">추천</span>':''}</td>`
          +`<td>${r.sheets}</td><td>${r.placed}/${r.total}${r.unplaced?` · 미배치 ${r.unplaced}`:''}</td>`
          +`<td>${(r.coverage*100).toFixed(1)}%</td><td>${r.bases}</td><td>${(r.ms/1000).toFixed(1)}s</td>`
          +`<td>${applied===`${r.w}x${r.h}`?'<span class="cmp-applied">적용됨</span>'
            :`<button type="button" class="ghost-button small cmp-apply" data-w="${r.w}" data-h="${r.h}">적용</button>`}</td></tr>`;
      }).join('')
      +'</tbody></table><p class="micro-note cmp-note">추천 = 미배치 0 → 시트 수 최소 → 상품 커버리지 최고(동률이면 회전 없는 기본 방향). 커버리지는 상품 면적/대지 면적 — 시트 요약의 점유율과 달리 베이스를 세지 않습니다. 적용은 시트 크기 입력에 반영하고 자동 배치를 다시 돌립니다.</p>';
    box.querySelectorAll('.cmp-apply').forEach(b=>b.addEventListener('click',()=>applyCompareSize(Number(b.dataset.w),Number(b.dataset.h))));
  }
  function applyCompareSize(w,h){
    const W=$('sheetW'),H=$('sheetH');
    if(W)W.value=String(w);
    if(H)H.value=String(h);
    if(lastCompare)lastCompare.applied=`${w}x${h}`;
    paintCompareTable();
    previewNesting();
  }
  async function exportNestingPdf(){
    const status=$('nestingStatus');
    try{
      const names=spotNames();
      setStatus('네스팅 시트 PDF 생성 중…','busy');
      const items=await collectNestingItems();
      // The previewed sheets win when they exist: the operator may have moved,
      // rotated or deleted items and added bases after the automatic pass.
      let packed;
      if(lastNesting&&lastNesting.sheets)packed={sheets:lastNesting.sheets,unplaced:lastNesting.unplaced||[]};
      else{
        const job=packJobForSize(items,nestingOptions());
        packed={sheets:job.packed.sheets.map(sh=>({...sh,size:{w:job.w,h:job.h}})),unplaced:job.packed.unplaced};
      }
      if(!packed.sheets.length)throw new Error('시트에 배치할 수 있는 이미지가 없습니다.');
      const tolerance=Number($('baseTolerance')?.value??0.3);
      const g=window.OutlineNestingGeometry.createBaseGeometry(tolerance);
      const opt=nestingOptions();
      const stem=filenameStem(els.outputName.value);
      const saved=[];
      for(let si=0;si<packed.sheets.length;si++){
        const sheet=packed.sheets[si];
        // The item travels at its own full size. The placed box may be smaller
        // than the artwork canvas, and passing the box size here would rescale
        // the art. Cut/white loops are shifted onto the packer's normalised
        // frame, so the PDF and the preview put the outline exactly where the
        // collision test assumed it.
        const sheetItems=sheet.result.placements.map(p=>{const shift=p.outlineShift||[0,0],src=sheet.subset[p._idx];return {...src,cutPaths:CutVector.shiftLoops(src.cutPaths,shift[0],shift[1]),whitePaths:CutVector.shiftLoops(src.whitePaths,shift[0],shift[1]),xMm:p.xMm,yMm:p.yMm,widthMm:p.sourceWidthMm,heightMm:p.sourceHeightMm,rot:p.rot};});
        const bases=sheet.result.bases.map(b=>({xMm:b.xMm,yMm:b.yMm,outer:g.outer,slit:g.slit}));
        // A sheet keeps the orientation it was packed in: an auto-turned job
        // must not be squeezed back into the unturned frame on export.
        const sz=sheet.size||{w:opt.sheetWidthMm,h:opt.sheetHeightMm};
        const blob=await OutlinePDF.createSheet({sheetWidthMm:sz.w,sheetHeightMm:sz.h,items:sheetItems,bases,whiteName:names.white,cutName:names.cut,whiteTint:tintDefault});
        saved.push(`${stem}-nesting-${sz.w}x${sz.h}-s${si+1}.pdf`);
        download(saved[saved.length-1],blob);
        // Browsers throttle back-to-back programmatic downloads.
        if(si<packed.sheets.length-1)await sleep(500);
      }
      const msg=nestingStatusText(packed)+(packed.unplaced.length?' (제외됨)':'');
      status.textContent=msg+` · ${saved.length}개 시트 저장`;
      setStatus(`네스팅 시트 ${saved.length}개 다운로드 완료 · `+msg);
    }catch(e){console.error(e);status.textContent='네스팅 PDF 생성 실패: '+e.message;setStatus('네스팅 PDF 생성 실패: '+e.message,'error');toast(e.message);}
  }


  // ---------------------------------------------------------------------------
  // Nesting sheet: manual editing
  // The automatic pack is only a starting point. On the sheet the operator can
  // drag an item, rotate it 90/180 degrees, delete it, and stamp extra bases.
  // Everything is measured from the same mm coordinates the packer produced, so
  // the PDF writer needs no special case for edited sheets.
  // ---------------------------------------------------------------------------
  let lastNesting = null;            // { sheets: [{ result, subset, labels, thumbnails, baseGeometry, edited }], unplaced, active }
  let nestSelection = null;          // { sheet, kind: 'item' | 'base', index }
  let nestTool = 'select';
  let nestDrag = null;
  const NEST_PAD_MM = 0.6;

  // The editor measures against the sheet it is drawing, never against the size
  // inputs. An auto-turned job packs into the swapped frame, so the typed
  // numbers stop describing what is on screen; the packer's own
  // result.sheetWidthMm is the authority. Falling back to the inputs keeps the
  // function usable before the first pack.
  
  // The packer caches each placement matrix at pack time. Anything that moves or
  // rotates a placement has to rebuild it, otherwise the dashed box (drawn from
  // xMm/yMm) moves while the artwork, white plate and cut line stay where they
  // were.

  
  
  
  
  
  function updateNestButtons() {
    const has = !!selectedPlacement();
    ['nestRotateBtn', 'nestFlipBtn', 'nestDeleteBtn'].forEach((id) => { const b = $(id); if (b) b.disabled = !has; });
    document.querySelectorAll('.nest-tools .tool-button').forEach((b) => {
      b.classList.toggle('active', (b.id === 'nestToolBase') === (nestTool === 'base'));
    });
  }
  
  
  
  function nestPointerDown(evt) {
    if (!lastNesting) return;
    evt.preventDefault();
    const svg = evt.currentTarget;
    const sheetIndex = Number(svg.dataset.sheet || 0);
    lastNesting.active = sheetIndex;
    const sheet = sheetAt(sheetIndex);
    const mm = svgPointToMm(svg, evt);
    if (nestTool === 'base') { addManualBase(mm); return; }
    const hit = hitTestNest(mm, sheet);
    nestSelection = hit ? { sheet: sheetIndex, kind: hit.kind, index: hit.index } : null;
    updateNestButtons();
    if (!nestSelection) return;
    const target = hit.kind === 'item' ? sheet.result.placements[hit.index] : sheet.result.bases[hit.index];
    nestDrag = { sheet: sheetIndex, hit, start: mm, origin: { x: target.xMm, y: target.yMm } };
    svg.setPointerCapture?.(evt.pointerId);
    svg.classList.add('dragging');
  }
  
  
  function rotatePlacement(step) {
    const p = selectedPlacement();
    if (!p || !lastNesting) return;
    p.rot = ((Number(p.rot) || 0) + step + 360) % 360;
    // A quarter turn swaps the footprint. Keep the item on the sheet.
    if (step % 180 !== 0) {
      const w = p.widthMm, h = p.heightMm;
      p.widthMm = h; p.heightMm = w;
      const rect = nestingSheetRect(selectionSheet());
      if (p.xMm + p.widthMm > rect.w) p.xMm = Math.max(0, rect.w - p.widthMm);
      if (p.yMm + p.heightMm > rect.h) p.yMm = Math.max(0, rect.h - p.heightMm);
    }
    refreshPlacementMatrix(p);
    markNestEdited(selectionSheet());
    drawNestingPreview();
  }
  function deleteSelectedPlacement() {
    if (!lastNesting || !nestSelection) return;
    const sheet = sheetAt(nestSelection.sheet);
    if (!sheet) return;
    if (nestSelection.kind === 'item') sheet.result.placements.splice(nestSelection.index, 1);
    else sheet.result.bases.splice(nestSelection.index, 1);
    nestSelection = null;
    sheet.result.placements.forEach(refreshPlacementMatrix);
    markNestEdited(sheet);
    drawNestingPreview();
    const st = $('nestingStatus');
    if (st) st.textContent = nestStatusLine(nestingSummary(sheet.result, sheet.subset.length) + ' · 수동 수정됨');
  }
  // A hand-placed base should not land on top of another base or an item, so a
  // blocked click walks outwards in 35 mm steps until it finds a free pocket.

  function findBaseSpot(x, y, sheet) {
    const { w, h } = nestingSheetRect(sheet);
    if (baseSpotFree(x, y, sheet)) return { x, y };
    for (let r = 1; r <= 8; r++) {
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [-1, 1], [1, -1], [-1, -1]]) {
        const nx = Math.max(0, Math.min(w - 35, x + dx * 35 * r));
        const ny = Math.max(0, Math.min(h - 35, y + dy * 35 * r));
        if (baseSpotFree(nx, ny, sheet)) return { x: nx, y: ny };
      }
    }
    return null;
  }
  function addManualBase(mm) {
    const sheet = activeSheet();
    if (!sheet) return;
    const { w, h } = nestingSheetRect(sheet);
    const wanted = { x: Math.max(0, Math.min(w - 35, mm.x - 17.5)), y: Math.max(0, Math.min(h - 35, mm.y - 17.5)) };
    const spot = findBaseSpot(wanted.x, wanted.y, sheet);
    if (!spot) { toast('베이스를 놓을 빈 자리가 없습니다.'); return; }
    sheet.result.bases.push({ xMm: Math.round(spot.x * 100) / 100, yMm: Math.round(spot.y * 100) / 100, manual: true });
    markNestEdited(sheet);
    drawNestingPreview();
    const st = $('nestingStatus');
    if (st) st.textContent = nestStatusLine(nestingSummary(sheet.result, sheet.subset.length) + ' · 베이스 추가됨');
  }
  function resetNestingEdits() {
    if (!lastNesting) return;
    lastNesting = null; nestSelection = null;
    previewNesting();
  }
  // Manual edits can park an item on top of a base. The packer would never do
  // that, so say so instead of shipping an overlapping sheet quietly.
  function nestOverlapCount() {
    if (!lastNesting) return 0;
    let n = 0;
    for (const sheet of lastNesting.sheets) {
      const { placements, bases } = sheet.result;
      for (const p of placements) {
        for (const b of bases) {
          if (p.xMm < b.xMm + 35 && p.xMm + p.widthMm > b.xMm && p.yMm < b.yMm + 35 && p.yMm + p.heightMm > b.yMm) { n++; break; }
        }
      }
    }
    return n;
  }
  function nestStatusLine(base) {
    const n = nestOverlapCount();
    return base + (n ? ` · ⚠ 베이스 ${n}곳과 겹침` : '');
  }

  async function loadFile(file,slot=-1){if(!file)return;if(state.job.busy){toast('처리가 끝난 뒤 새 이미지를 선택하세요.');return;}$('workflowStep3').disabled=true;$('workflowStep4').disabled=true;if(!/image\/(png|webp)/.test(file.type)){toast('투명 알파가 있는 PNG 또는 WEBP 이미지를 선택하세요.');return;}const loadVersion=++state.job.loadVersion;if(slot>=0)batchStore.setActive(slot);state.geometry.mask=null;state.geometry.autoMask=null;state.geometry.whitePaths=[];state.geometry.whiteAreaMm2=0;state.editor.history=[];state.geometry.metrics=null;state.geometry.cutLoops=null;state.geometry.cutVectorInfo=null;state.job.dirty=false;state.art.artCanvas=null;state.art.overlayCanvas=null;state.job.maskSlot=slot;setEnabled(false);updateWhiteInfo();resetScaffoldInfo();els.processBtn.disabled=true;state.job.file=file;state.job.sourceName=file.name;if(!state.job.customFileName)els.outputName.value=filenameStem(file.name.replace(/\.(?:png|webp)$/i,''));
    try{const bitmap=await createImageBitmap(file);if(loadVersion!==state.job.loadVersion){bitmap.close();return;}if(state.job.sourceBitmap)state.job.sourceBitmap.close();state.job.sourceBitmap=bitmap;const tmp=document.createElement('canvas');tmp.width=bitmap.width;tmp.height=bitmap.height;tmp.getContext('2d').drawImage(bitmap,0,0);const data=tmp.getContext('2d').getImageData(0,0,tmp.width,tmp.height).data;let minX=tmp.width,minY=tmp.height,maxX=-1,maxY=-1,hasTransparency=false;for(let y=0;y<tmp.height;y++)for(let x=0;x<tmp.width;x++){const a=data[(y*tmp.width+x)*4+3];if(a<250)hasTransparency=true;if(a>1){if(x<minX)minX=x;if(x>maxX)maxX=x;if(y<minY)minY=y;if(y>maxY)maxY=y;}}
      if(maxX<minX)throw new Error('alpha 채널에서 전경을 찾을 수 없습니다.');if(!hasTransparency){state.job.file=null;els.processBtn.disabled=true;setStatus('투명 알파가 없습니다. 배경이 제거된 PNG/WEBP를 선택하세요.','error');toast('투명 알파가 있는 입력이 필요합니다.');return;}const cw=maxX-minX+1,ch=maxY-minY+1;const crop=document.createElement('canvas');crop.width=cw;crop.height=ch;
      // Mirror happens here, on the cropped pixels, so every downstream stage
      // (silhouette, white spot, scaffold, preview, PDF) follows automatically.
      const cctx=crop.getContext('2d');
      if(state.job.flipX){cctx.translate(cw,0);cctx.scale(-1,1);}
      cctx.drawImage(tmp,minX,minY,cw,ch,0,0,cw,ch);
      state.art.croppedCanvas=crop;
      els.fileMeta.classList.remove('hidden');els.fileMeta.innerHTML=`<b>${escapeHtml(file.name)}</b><br>${bitmap.width} × ${bitmap.height}px · alpha bbox ${cw} × ${ch}px`;
      els.processBtn.disabled=false;setStatus('이미지 준비 완료 · 설정을 확인하고 파이프라인을 실행하세요.');toast('이미지를 브라우저 메모리에 불러왔습니다.');
      // Fast preview before processing.
      els.canvasWrap.classList.remove('empty-state');els.canvasWrap.classList.add('has-image');const ctx=els.canvas.getContext('2d');els.canvas.width=bitmap.width;els.canvas.height=bitmap.height;
      if(state.job.flipX){ctx.translate(bitmap.width,0);ctx.scale(-1,1);}
      ctx.drawImage(bitmap,0,0);
    }catch(e){if(loadVersion===state.job.loadVersion)setStatus('이미지 읽기 실패: '+e.message,'error');}
  }
  // RLE lives in rle.js now; keep the local names for call sites.

  async function saveBatchInto(index){
    if(!batchStore.inRange(index)||!state.geometry.mask||!state.art.artCanvas)return;
    // Capture the whole item synchronously. The await below must never re-read
    // `state`, otherwise a tab switch mid-save mixes two items together.
    const prevRec=batchStore.ref(index);
    const snapshot={whiteTint:prevRec&&Number.isFinite(prevRec.whiteTint)?prevRec.whiteTint:tintDefault,name:batchFiles[index]?.name||state.job.sourceName,settingsKey:settingsKey(),sourceName:state.job.sourceName,w:state.art.w,h:state.art.h,ppm:state.art.ppm,maskRle:packMask(state.geometry.mask),autoRle:packMask(state.geometry.autoMask||state.geometry.mask),whitePaths:JSON.parse(JSON.stringify(state.geometry.whitePaths)),whiteAreaMm2:state.geometry.whiteAreaMm2,metrics:JSON.parse(JSON.stringify(state.geometry.metrics||{})),outputName:els.outputName.value,customFileName:state.job.customFileName,dirty:state.job.dirty,history:state.editor.history.map(packMask),cutLoops:state.geometry.cutLoops?JSON.parse(JSON.stringify(state.geometry.cutLoops)):null,file:batchFiles[index],pixels:state.art.w*state.art.h};
    const canvas=state.art.artCanvas;
        // Exact blank size for the nest list, measured while the mask is in hand:
    // listing a design must never have to decode its artwork again.
    try{const cb=cropBoxFor(state.geometry.mask,state.art.w,state.art.h);snapshot.cutBoxMm=[cb.width/state.art.ppm,cb.height/state.art.ppm];}catch(_){snapshot.cutBoxMm=null;}
    snapshot.artBlob=await blobFromCanvas(canvas);
    batchStore.put(index,snapshot);
    renderBatchQueue();
  }
  
  function renderBatchQueue(){
    updateTintScope();
    renderNestItemList();
    const bar=$('batchQueueBar'),btn=$('batchProcessBtn');if(!bar)return;
    const many=batchFiles.length>1;bar.classList.toggle('hidden',!many);btn.classList.toggle('hidden',!many);
    btn.disabled=batchBusy||!many;btn.textContent=batchBusy?'배치 처리 중…':`전체 ${batchFiles.length}개 처리`;
    if(!many){bar.innerHTML='';return;}
    const active=batchStore.active;
    bar.innerHTML=`<div class="batch-head"><b>이미지 배치</b><span>${batchStore.completedCount()}/${batchFiles.length} 처리 완료</span></div><div class="batch-items">${batchFiles.map((f,i)=>`<button type="button" class="batch-item ${i===active?'active':''} ${batchStore.has(i)?'done':''}" data-batch-index="${i}" title="${escapeHtml(f.name)}"><span>${batchStore.has(i)?'✓':String(i+1).padStart(2,'0')}</span>${escapeHtml(f.name)}</button>`).join('')}</div><small>공통 설정 · 결과는 목록에서 하나씩 미리보기/편집하고 각자 내보냅니다.</small>`;
    bar.querySelectorAll('[data-batch-index]').forEach(b=>{
      b.disabled=batchBusy;
      b.addEventListener('click',()=>withEditor(()=>selectBatchItem(Number(b.dataset.batchIndex))));
    });
  }
  
  

  
  

  // One numbered flow (1 업로드 · 2 세부설정 · 3 편집 · 4 내보내기): the top nav
  // and the sidebar/workspace badges share it; nav buttons scroll to the step.
  document.querySelectorAll('.workflow-step[data-goto]').forEach(btn=>btn.addEventListener('click',()=>{
    if(btn.disabled)return;
    const t=document.getElementById(btn.dataset.goto);
    if(t)t.scrollIntoView({behavior:'smooth',block:'start'});
    document.querySelectorAll('.workflow-step').forEach(b=>{
      const on=b===btn;
      b.classList.toggle('active',on);
      if(on)b.setAttribute('aria-current','step');else b.removeAttribute('aria-current');
    });
  }));
  document.querySelectorAll('.layer-toggle').forEach(btn=>btn.addEventListener('click',()=>{const layer=btn.dataset.layer,key=layer==='art'?'showArt':layer==='white'?'showWhite':'showCut';state[key]=!state[key];if(layer==='white')els.whitePreview.checked=state.view.showWhite;btn.classList.toggle('active',state[key]);btn.setAttribute('aria-pressed',String(state[key]));btn.querySelector('.eye').textContent=state[key]?'◉':'○';render();}));
  els.fileInput.addEventListener('change',async e=>{const files=Array.from(e.target.files||[]);e.target.value='';if(!files.length)return;batchGeneration++;   // stop any running batch immediately
   withEditor(async()=>{batchFiles=files;batchStore.reset(files.length);batchStore.setActive(0);state.job.customFileName=false;renderBatchQueue();await loadFile(files[0],0);});});
  els.processBtn.addEventListener('click',()=>withEditor(async()=>{await processPipeline();state.job.maskSlot=batchFiles.length>1?batchStore.active:-1;if(batchStore.active>=0&&batchFiles.length>1&&state.geometry.mask)await saveBatchInto(batchStore.active);}));
  $('batchProcessBtn').addEventListener('click',()=>withEditor(processBatch));
  els.brushTool.addEventListener('click',()=>setTool('brush'));els.eraserTool.addEventListener('click',()=>setTool('eraser'));
  els.brushSize.addEventListener('input',()=>{els.brushSizeText.value=Number(els.brushSize.value).toFixed(1).replace(/\.0$/,'')+' mm';render();});
  els.undoBtn.addEventListener('click',undo);els.resetEditsBtn.addEventListener('click',resetEdits);els.fitBtn.addEventListener('click',()=>{els.canvas.style.maxWidth='100%';els.canvas.style.maxHeight='100%';});
  els.pdfBtn.addEventListener('click',exportPdf);els.svgBtn.addEventListener('click',exportSvg);els.pngBtn.addEventListener('click',exportPng);els.jsonBtn.addEventListener('click',exportJson);
  // Mirroring invalidates the current result. Re-derive it from the source image
  // instead of trying to mirror the mask after the fact.
  $('flipX')?.addEventListener('change',async(e)=>{
    state.job.flipX=!!e.target.checked;
    if(!state.job.file)return;
    const slot=batchStore.active>=0?batchStore.active:-1;
    await loadFile(state.job.file,slot);
    if(state.job.flipX!==!!$('flipX').checked)return;
    if(state.art.croppedCanvas){markPipelineDirty();await processPipeline();}
    else setStatus('이미지를 다시 불러오지 못했습니다.','error');
  });
  $('nestingPreviewBtn')?.addEventListener('click',previewNesting);$('nestingPdfBtn')?.addEventListener('click',exportNestingPdf);
  // One export panel, two destinations: the operator picks single piece or
  // nesting sheet and only the controls for that choice stay on screen.
  function setExportMode(mode){
    state.job.exportMode=mode==='sheet'?'sheet':'single';
    const sheet=state.job.exportMode==='sheet';
    els.modeSingle?.classList.toggle('active',!sheet);
    els.modeSheet?.classList.toggle('active',sheet);
    if(els.modeSingle)els.modeSingle.setAttribute('aria-pressed',String(!sheet));
    if(els.modeSheet)els.modeSheet.setAttribute('aria-pressed',String(sheet));
    if(els.singleExportBox)els.singleExportBox.hidden=sheet;
    if(els.sheetExportBox)els.sheetExportBox.hidden=!sheet;
    if(sheet)renderNestItemList();
    if(els.expoSummary)els.expoSummary.textContent=sheet?'배치 · 시트 PDF':'PDF · SVG · PNG';
  }
  els.modeSingle?.addEventListener('click',()=>setExportMode('single'));
  els.modeSheet?.addEventListener('click',()=>setExportMode('sheet'));
  setExportMode('single');
  $('pdfImportInput')?.addEventListener('change',async(e)=>{const files=[...(e.target.files||[])];e.target.value='';await importFinishedPdfs(files);});
  $('pdfImportClear')?.addEventListener('click',()=>{pdfNestingItems.length=0;renderPdfImportList();$('nestingPreview')?.classList.add('hidden');const st=$('nestingStatus');if(st)st.textContent='';toast('가져온 PDF를 비웠습니다.');});
  els.whiteSwatch.addEventListener('change',()=>{const custom=els.whiteSwatch.value==='custom';els.whiteCustomWrap.classList.toggle('hidden',!custom);if(custom)els.whiteCustom.focus();});
  els.whitePreview.addEventListener('change',()=>{state.view.showWhite=els.whitePreview.checked;const btn=document.querySelector('.layer-toggle[data-layer="white"]');if(btn){btn.classList.toggle('active',state.view.showWhite);btn.setAttribute('aria-pressed',String(state.view.showWhite));btn.querySelector('.eye').textContent=state.view.showWhite?'◉':'○';}render();});els.outputName.addEventListener('input',()=>{state.job.customFileName=true;});
  els.editWhiteTint?.addEventListener('input',()=>{
    const v=Number(els.editWhiteTint.value),cl=Number.isFinite(v)?Math.max(0,Math.min(100,v)):100;
    if(activeRecord())batchStore.update(batchStore.active,{whiteTint:cl});else tintDefault=cl;
    updateWhiteTintLabel();render();
  });
  els.editWhiteTint?.addEventListener('change',updateWhiteTintLabel);
  updateWhiteTintLabel();
  SETTING_IDS.forEach(id=>$(id).addEventListener('input',markPipelineDirty));
  els.canvas.addEventListener('pointerdown',pointerDown);els.canvas.addEventListener('pointermove',pointerMove);els.canvas.addEventListener('pointerup',pointerUp);els.canvas.addEventListener('pointercancel',pointerUp);els.canvas.addEventListener('pointerleave',()=>{if(!state.editor.painting){state.editor.cursor=null;render();}});

  $('nestToolSelect')?.addEventListener('click',()=>{nestTool='select';updateNestButtons();});
  $('nestToolBase')?.addEventListener('click',()=>{nestTool='base';updateNestButtons();});
  $('nestRotateBtn')?.addEventListener('click',()=>rotatePlacement(90));
  $('nestFlipBtn')?.addEventListener('click',()=>rotatePlacement(180));
  $('nestDeleteBtn')?.addEventListener('click',deleteSelectedPlacement);
  $('nestResetBtn')?.addEventListener('click',resetNestingEdits);
  $('nestCompareBtn')?.addEventListener('click',()=>withEditor(compareSheetSizes));
  $('basePlus')?.addEventListener('click',()=>{const i=$('extraBaseCount');if(!i)return;i.value=String(Math.min(200,(Number(i.value)||0)+1));markExtraBases();});
  $('baseMinus')?.addEventListener('click',()=>{const i=$('extraBaseCount');if(!i)return;i.value=String(Math.max(0,(Number(i.value)||0)-1));markExtraBases();});
  $('extraBaseCount')?.addEventListener('input',()=>{markExtraBases();});
  function markExtraBases(){const n=Number($('extraBaseCount')?.value)||0;const note=$('baseCountNote');if(note)note.textContent=n?`자동 베이스에 ${n}개 더 놓습니다`:'자동으로 채운 베이스에 더합니다';}
  markExtraBases();
  // Throwing the sheets away has to throw their numbers away too. Hiding the
  // drawing while the status line keeps reporting "행 1개 · 배치 2/2 · 점유율
  // 90.9%" leaves numbers on screen that read as a report about the size just
  // typed - they measured a sheet that no longer exists. Same shape of defect
  // as the comparison table that was hidden with its rows still inside it.
  const resetNestingPreview=()=>{if(lastNesting){lastNesting=null;nestSelection=null;updateNestButtons();$('nestingPreview')?.classList.add('hidden');$('nestEditStep')?.setAttribute('hidden','');}
    const staleStatus=$('nestingStatus');if(staleStatus)staleStatus.textContent='';
    const staleSummary=$('nestSummaryText');if(staleSummary)staleSummary.textContent='';if(lastCompare){lastCompare=null;const cb=$('nestCompareBox');if(cb){cb.setAttribute('hidden','');cb.innerHTML='';}}};
  ['sheetW','sheetH','sheetGap'].forEach((id)=>$(id)?.addEventListener('input',resetNestingPreview));
  ['packOrder','packPrecision'].forEach((id)=>$(id)?.addEventListener('change',resetNestingPreview));
  $('sheetAutoTurn')?.addEventListener('change',resetNestingPreview);
  $('packAbsorb')?.addEventListener('change',resetNestingPreview);

  // Test/bench hook: lets a harness pack the very items the UI would pack.
  window.OutlineApp={collectNestingItems,nestingOptions,nestJobList,setNestQty,renderNestItemList,compareSheetSizes,compareRank,packJobForSize,nestingSheetRect,selectionSheet,svgPointToMm,hitTestNest,activeSheet};

  window.addEventListener('keydown',e=>{if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='z'){e.preventDefault();undo();}});
  for(const ev of ['dragenter','dragover'])els.dropZone.addEventListener(ev,e=>{e.preventDefault();els.dropZone.classList.add('dragover');});
  for(const ev of ['dragleave','drop'])els.dropZone.addEventListener(ev,e=>{e.preventDefault();els.dropZone.classList.remove('dragover');});
  els.dropZone.addEventListener('drop',e=>{const f=e.dataTransfer.files?.[0];if(!f)return;batchGeneration++;withEditor(async()=>{batchFiles=[f];batchStore.reset(1);batchStore.setActive(0);await loadFile(f,0);});});
})();
