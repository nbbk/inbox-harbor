'use strict';
const {crc32,deflateSync}=require('node:zlib');
function chunk(name,bytes){
  const data=Buffer.concat([Buffer.from(name),bytes]);
  const size=Buffer.alloc(4),crc=Buffer.alloc(4);
  size.writeUInt32BE(bytes.length);crc.writeUInt32BE(crc32(data));
  return Buffer.concat([size,data,crc]);
}
// Local envelope artwork. Render only the two fixed icon sizes, once per process.
function icon(size){
  const header=Buffer.alloc(13);
  header.writeUInt32BE(size);header.writeUInt32BE(size,4);
  header[8]=8;header[9]=2;
  const pixels=Buffer.alloc(size*(1+size*3));
  for(let y=0;y<size;y++)for(let x=0;x<size;x++){
    const dx=Math.abs((x+.5)/size-.5),v=(y+.5)/size;
    const paper=dx<.31&&v>.278&&v<.722&&Math.hypot(Math.max(0,dx-.26),Math.max(0,Math.abs(v-.5)-.172))<.05;
    const flap=Math.abs(v-(.548-dx*.78))<.026;
    const rgb=paper&&!flap?0xf2fbff:flap&&paper?0x126c89:0x106b8c;
    pixels.writeUIntBE(rgb,y*(1+size*3)+1+3*x,3);
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(pixels)),chunk('IEND',Buffer.alloc(0))]);
}
function register(app,auth,siteName){
  const icons=[];
  for(const size of [192,512]){
    const src='/pwa-'+size+'.png';
    let png;
    app.get(src,(req,res)=>res.type('png').send(png ||= icon(size)));
    icons.push({src,type:'image/png',sizes:size+'x'+size});
  }
  app.get('/manifest.webmanifest',(req,res)=>{
    const name=siteName(auth);
    const custom=auth.setting('branding_logo','');
    const list=icons.slice();
    if(/^data:image\/(png|jpeg|webp);base64,/.test(custom)){
      list.unshift({src:custom,type:custom.slice(5,custom.indexOf(';'))});
    }
    res.set({'Content-Type':'application/manifest+json','Cache-Control':'no-store'}).send(JSON.stringify({
      id:'/',name,short_name:[...name].slice(0,12).join(''),lang:'zh-CN',
      start_url:'/',scope:'/',display:'standalone',theme_color:'#106b8c',background_color:'#ffffff',icons:list
    }));
  });
}
module.exports={register};
