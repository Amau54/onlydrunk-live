/* Selfie Segmenter (square v1), local inference only. See NOTICE.txt. */
'use strict';

const N = 256;
let engine;

// Expand IEEE 754 binary16 once, including on Android WebViews predating Float16Array.
async function initialise(binary, weights) {
  if (weights.byteLength !== 212802) throw new Error('incomplete model');
  const {instance} = await WebAssembly.instantiate(binary, {env:{exp:Math.exp}});
  const model = instance.exports;
  const parameters = new Float32Array(model.memory.buffer, model.parameters(), weights.byteLength / 2);
  const words = new Uint16Array(weights);
  for (let i=0; i<words.length; ++i) {
    const word = words[i], exponent = (word >> 10) & 31, fraction = word & 1023;
    const value = exponent ? (1024 + fraction) * 2 ** (exponent - 25) : fraction * 2 ** -24;
    parameters[i] = word >> 15 ? -value : value;
  }
  return model;
}

// Photographs only. Sample a neighbourhood of the low-resolution alpha mask
// with more weight on pixels matching the original hair/clothing colour.
// The fast path skips the colour comparisons away from the contour.
function refineStill(alpha, pixels, detail, rgba) {
  const size=N*3;
  for (let y=0; y<N; ++y) for (let x=0; x<N; ++x) {
    const centre=y*N+x;
    const value=alpha[centre];
    const uniform=(value===0 || value===255) &&
      alpha[centre-1]===value && alpha[centre+1]===value &&
      alpha[centre-N]===value && alpha[centre+N]===value;
    if (uniform && value===0) continue;
    for (let j=-1; j<=1; ++j) for (let i=-1; i<=1; ++i) {
      const px=4*((3*y+j+1)*size+3*x+i+1);
      if (uniform) { rgba[px+3]=255; continue; }
      let sum=0, scale=0;
      for (let dy=-1; dy<=1; ++dy) for (let dx=-1; dx<=1; ++dx) {
        if (x+dx<0 || x+dx>=N || y+dy<0 || y+dy>=N) continue;
        const p=centre+dy*N+dx;
        const r=pixels[4*p]-detail[px], g=pixels[4*p+1]-detail[px+1], b=pixels[4*p+2]-detail[px+2];
        const distance=4+(3*dx-i)**2+(3*dy-j)**2;
        const weight=1 / (distance*distance*(750+r*r+g*g+b*b));
        scale+=weight;
        sum+=weight*alpha[p];
      }
      rgba[px+3]=sum/scale;
    }
  }
}

self.onmessage = async ({ data }) => {
  const {id, pixels, detail, binary, weights} = data;
  try {
    if (binary) {
      engine = initialise(binary, weights);
      await engine;
      return;
    }
    const model = await engine;
    const input = new Uint8Array(model.memory.buffer, model.input(), N*N*4);
    input.set(pixels);
    const ptr = model.segment();
    if (!ptr) throw new Error('incompatible model');
    const detected = !!model.intact();
    const alpha = new Uint8Array(model.memory.buffer, ptr, N*N);
    const rgba = new Uint8ClampedArray(detail ? detail.length : N*N*4);
    if (detected && detail) refineStill(alpha, pixels, detail, rgba);
    else if (detected) for (let i=0; i<alpha.length; ++i) rgba[4*i+3]=alpha[i];
    input.fill(0);
    self.postMessage({id, rgba, detected}, [rgba.buffer]);
  } catch {
    self.postMessage({id, unavailable:true});
  }
};
