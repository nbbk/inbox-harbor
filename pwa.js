'use strict';
const {crc32,deflateSync}=require('node:zlib');
function chunk(name,bytes){
  const data=Buffer.concat([Buffer.from(name),bytes]);
  const size=Buffer.alloc(4),crc=Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);crc.writeUInt32BE(crc32(data));
  return Buffer.concat([size,data,crc]);
}
// Default IH gold mark, matching the in-app brand mark. Rendered once per size.
const GLYPHS={I:['111','010','010','010','111'],H:['101','101','111','101','101']};
function icon(size){
  const header=Buffer.alloc(13);
  header.writeUInt32BE(size);header.writeUInt32BE(size,4);
  header[8]=8;header[9]=2;
  const pixels=Buffer.alloc(size*(1+size*3));
  const cell=size*0.11, textW=cell*7, textH=cell*5, ox=(size-textW)/2, oy=(size-textH)/2;
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const u=(x+.5)/size,v=(y+.5)/size;
    const inSquare=Math.hypot(Math.max(0,Math.abs(u-.5)-.34),Math.max(0,Math.abs(v-.5)-.34))<.14;
    let rgb=inSquare?0xeec362:0x082e63;
    if(inSquare){
      const gx=Math.floor((x-ox)/cell),gy=Math.floor((y-oy)/cell);
      const glyph=gx<3?GLYPHS.I[gy]:gx>3?GLYPHS.H[gy]:null;
      if(glyph&&gy>=0&&gy<5&&glyph[gx<3?gx:gx-4]==='1')rgb=0x0a2144;
    }
    pixels.writeUIntBE(rgb,y*(1+size*3)+1+3*x,3);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}
function customLogo(auth){
  const custom=auth.setting('branding_logo','');
  const match=/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(custom||'');
  return match?{type:match[1],bytes:Buffer.from(match[2],'base64')}:null;
}
function register(app,auth,siteName){
  const icons=[];
  for(const size of [192,512]){
    const src='/pwa-'+size+'.png';
    let png;
    app.get(src,(req,res)=>res.type('png').send(png ||= icon(size)));
    icons.push({src,type:'image/png',sizes:size+'x'+size});
  }
  const sendSiteIcon=(req,res)=>{
    const custom=customLogo(auth);
    res.set('Cache-Control','no-store');
    if(custom)return res.type(custom.type).send(custom.bytes);
    return res.type('png').send(icon(192));
  };
  app.get('/site-icon',sendSiteIcon);
  app.get('/favicon.ico',sendSiteIcon);
  app.get('/apple-touch-icon.png',(req,res)=>{
    const custom=customLogo(auth);
    res.set('Cache-Control','no-store');
    if(custom&&custom.type==='image/png')return res.type('png').send(custom.bytes);
    return res.type('png').send(icon(192));
  });
  app.get('/manifest.webmanifest',(req,res)=>{
    const name=siteName(auth);
    const custom=auth.setting('branding_logo','');
    const list=icons.slice();
    if(/^data:image\/(png|jpeg|webp);base64,/.test(custom)){
      list.unshift({src:custom,type:custom.slice(5,custom.indexOf(';'))});
    }
    res.set({'Content-Type':'application/manifest+json','Cache-Control':'no-store'}).send(JSON.stringify({
      id:'/',name,short_name:[...name].slice(0,12).join(''),lang:'zh-CN',
      start_url:'/',scope:'/',display:'standalone',theme_color:'#082e63',background_color:'#040a18',icons:list
    }));
  });
}
module.exports={register};
