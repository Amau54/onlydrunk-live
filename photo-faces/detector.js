/* Dedicated worker for the 128×128 short-range BlazeFace graph, revision 1.
 * See NOTICE.txt for provenance and weight conversion. Only model weights
 * travel from the app origin. No image, feature or result is persisted.
 */
'use strict';

const SIZE = 128;
const MAX_FACES = 8;

// Only the convolution kernels use WebAssembly. Both paths share the weights,
// anchor decoding and suppression. Keep the scalar path for old WebViews.
async function loadKernels(binary) {
  if (typeof WebAssembly === 'undefined') return null;
  if(binary===undefined){
    const response = await fetch('kernels.wasm',{mode:'same-origin'});
    if (!response.ok) return null;
    binary=await response.arrayBuffer();
  }
  if(!binary)return null;
  const {instance} = await WebAssembly.instantiate(binary);
  return instance.exports;
}

async function buildDetector(bytes,binary) {
  const acceleration = loadKernels(binary).catch(() => null);
  if(!bytes){
    const response = await fetch('blaze-v1.bin', { mode: 'same-origin' });
    if (!response.ok) throw new Error('Modèle photo indisponible');
    bytes = await response.arrayBuffer();
  }
  if (bytes.byteLength !== 202780) throw new Error('Modèle photo incomplet');
  // Unpack FP16 once, including on WebViews without Float16Array.
  const halves = new Uint16Array(bytes);
  const weights = Float32Array.from(halves, word => {
    const exponent = (word >> 10) & 31;
    const mantissa = word & 1023;
    const sign = word >> 15 ? -1 : 1;
    return sign * (exponent ? (1024 + mantissa) * 2 ** (exponent - 25) : mantissa * 2 ** -24);
  });
  let offset = 0;
  function readLayer(channels, filters) {
    const kernel = weights.subarray(offset, offset += channels * filters);
    const bias = weights.subarray(offset, offset += filters);
    return { kernel, bias, output: filters };
  }

  // First convolution and the residual blocks (depthwise 3×3 + 1×1).
  const first = readLayer(5 * 5 * 3, 24);
  let channels = 24;
  const blocks = [24,28,32,36,42,48,56,64,72,80,88,96,96,96,96,96].map(output => {
    const depth = readLayer(9, channels);
    const project = readLayer(channels, output);
    const stride = output === 32 || output === 48 || (channels === 88 && output === 96) ? 2 : 1;
    channels = output;
    return { depth, project, stride };
  });
  // Different number of anchors per cell on each grid.
  const fine = readLayer(88, 2), coarse = readLayer(96, 6);
  const heads = [
    { grid:16, channels:88, logits:fine, anchors:readLayer(88, 32) },
    { grid:8, channels:96, logits:coarse, anchors:readLayer(96, 96) },
  ];
  if (offset !== weights.length) throw new Error('Modèle photo incompatible');

  const logits = new Float32Array(512);
  const anchors = new Float32Array(512 * 16);
  const simd = await acceleration;
  if (simd) {
    const memory = simd.memory.buffer;
    new Float32Array(memory,simd.weights(),weights.length).set(weights);
    const rgba = new Uint8Array(memory,simd.input(),SIZE*SIZE*4);
    const features = [0,1].map(i => new Float32Array(memory,simd.plane(i),64*64*28));
    simd.pack(0,75,24);
    for (const {depth,project} of blocks) {
      simd.pack(project.kernel.byteOffset/4,depth.output,project.output);
    }
    return pixels => {
      brightenSample(pixels);
      rgba.set(pixels);
      simd.first();
      const hits = [];
      let page = 0, side = 64;
      for (const block of blocks) {
        const {depth,project,stride} = block;
        simd.block(page,depth.kernel.byteOffset/4,side,stride,depth.output,project.output);
        page = 1-page;
        side /= stride;
        if (project.output===88 || block===blocks[blocks.length-1]) {
          decode(features[page],project.output===88 ? heads[0] : heads[1],logits,anchors,hits);
        }
      }
      return mergeOverlaps(hits);
    };
  }

  // Reuse activation buffers between frames. Each location stores its channels together.
  const [a,b,temp] = Array.from({length:3}, () => new Float32Array(64 * 64 * 28));
  const patch = new Float32Array(75);
  return pixels => {
    brightenSample(pixels);
    const hits = [];
    // 5×5, stride 2, SAME zero padding (one pixel before, two after).
    for (let y = 0; y < 64; y++) {
      for (let x = 0; x < 64; x++) {
        let k = 0;
        for (let row = y*2 - 1; row < y*2 + 4; row++) {
          for (let col = x*2 - 1; col < x*2 + 4; col++) {
            if (row < 0 || col < 0 || row >= SIZE || col >= SIZE) {
              patch.fill(0, k, k+3);
              k += 3;
            } else {
              const i = (row * SIZE + col) * 4;
              patch[k++] = pixels[i] / 127.5 - 1;
              patch[k++] = pixels[i+1] / 127.5 - 1;
              patch[k++] = pixels[i+2] / 127.5 - 1;
            }
          }
        }
        project(patch, 0, 75, first, a, (y * 64 + x) * 24);
      }
    }
    for (let i=0; i<64*64*24; i++) a[i] = Math.max(0, a[i]);
    let input = a, out = b, side = 64;
    for (const block of blocks) {
      const { depth, stride } = block;
      const n = depth.output, m = block.project.output;
      const size = side / stride;
      depthwise(input, temp, depth, side, stride);
      for (let cell = 0; cell < size * size; cell++) {
        const base = cell * m;
        project(temp, cell * n, n, block.project, out, base);
        // Add the skip connection, downsampling by 2×2 max pooling as needed.
        if (stride === 1) {
          for (let i=0; i<n; i++) out[base+i] += input[cell*n+i];
        } else {
          const start = (Math.floor(cell/size) * side + cell%size) * 2 * n;
          for (let i=start; i<start+n; i++) {
            out[base+i-start] += Math.max(input[i], input[i+n], input[i+side*n], input[i+side*n+n]);
          }
        }
        for (let i=base; i<base+m; i++) out[i] = Math.max(0, out[i]);
      }
      side = size;
      [input, out] = [out, input];
      if (m === 88 || block === blocks[blocks.length-1]) {
        decode(input, m === 88 ? heads[0] : heads[1], logits, anchors, hits);
      }
    }
    return mergeOverlaps(hits);
  };
}

// Adjust only the tiny inference copy on dark dance floors. Ignore the
// brightest 5% (spotlights, phone screens) and limit noise amplification.
function brightenSample(pixels) {
  const peaks = new Uint16Array(256);
  for (let i=0; i<pixels.length; i+=4) {
    peaks[Math.max(pixels[i],pixels[i+1],pixels[i+2])]++;
  }
  let high = 255, count = 0;
  while (high > 0 && (count += peaks[high]) < SIZE*SIZE*0.05) high--;
  if (high >= 144 || !high) return;
  const gain = Math.min(3.5, 144 / high);
  for (let i=0; i<pixels.length; i+=4) {
    pixels[i] *= gain;
    pixels[i+1] *= gain;
    pixels[i+2] *= gain;
  }
}

// Multiply four output channels per pass so the same input stays in registers.
function project(source, start, n, {kernel, bias, output}, target, base) {
  let i = 0;
  for (; i+3 < output; i+=4) {
    let a = bias[i], b = bias[i+1], c = bias[i+2], d = bias[i+3];
    for (let j = 0, p = i*n; j < n; j++, p++) {
      const x = source[start+j];
      a += x * kernel[p];
      b += x * kernel[p+n];
      c += x * kernel[p+2*n];
      d += x * kernel[p+3*n];
    }
    target[base+i] = a;
    target[base+i+1] = b;
    target[base+i+2] = c;
    target[base+i+3] = d;
  }
  for (; i < output; i++) {
    let sum = bias[i];
    for (let j=0; j<n; j++) sum += source[start+j] * kernel[i*n+j];
    target[base+i] = sum;
  }
}

function depthwise(input, out, {kernel, bias, output:n}, side, stride) {
  const padding = stride === 1 ? 1 : 0;
  let base = 0;
  for (let y = 0; y < side; y+=stride) {
    for (let x = 0; x < side; x+=stride) {
      out.set(bias, base);
      for (let dy=0; dy<3; dy++) {
        const row = y + dy - padding;
        if (row < 0 || row >= side) continue;
        for (let dx=0; dx<3; dx++) {
          const col = x + dx - padding;
          if (col < 0 || col >= side) continue;
          const source = (row*side+col)*n, k = (dy*3+dx)*n;
          for (let i = 0; i < n; i++) out[base+i] += input[source+i] * kernel[k+i];
        }
      }
      base += n;
    }
  }
}

function decode(input, head, logits, anchors, hits) {
  const { grid, channels, logits:scores, anchors:boxes } = head;
  for (let cell = 0; cell < grid * grid; cell++) {
    const base = cell * scores.output;
    project(input, cell*channels, channels, scores, logits, base);
    let decoded = false;
    for (let anchor = base; anchor < base+scores.output; anchor++) {
      if (logits[anchor] < 0) continue; // confidence < 50%
      if (!decoded) {
        project(input, cell*channels, channels, boxes, anchors, base*16);
        decoded = true;
      }
      const dx = (cell%grid + 0.5) / grid;
      const dy = (Math.floor(cell/grid) + 0.5) / grid;
      const values = anchors.slice(anchor*16, anchor*16 + 12);
      for (let j=0; j<12; j+=2) {
        values[j] = values[j] / SIZE + (j === 2 ? 0 : dx);
        values[j+1] = values[j+1] / SIZE + (j === 2 ? 0 : dy);
      }
      hits.push({score:1 / (1 + Math.exp(-logits[anchor])), values});
    }
  }
}

function overlaps([ax,ay,aw,ah], [bx,by,bw,bh]) {
  const width = Math.min(ax+aw/2, bx+bw/2) - Math.max(ax-aw/2, bx-bw/2);
  const height = Math.min(ay+ah/2, by+bh/2) - Math.max(ay-ah/2, by-bh/2);
  const area = Math.max(0,width) * Math.max(0,height);
  return area > 0.3 * (aw*ah + bw*bh - area);
}

// Weighted non-max suppression. Blend the anchors of each face to avoid jumps
// when the best scoring anchor changes from one video frame to the next.
function mergeOverlaps(hits) {
  hits.sort((a,b) => b.score-a.score);
  const faces = [];
  while (hits.length && faces.length < MAX_FACES) {
    const best = hits.shift();
    const average = best.values.map(value => value*best.score);
    let weight = best.score;
    hits = hits.filter(({score, values}) => {
      if (!overlaps(best.values, values)) return true;
      weight += score;
      for (let i=0; i<average.length; i++) average[i] += score*values[i];
      return false;
    });
    // Require agreement from nearby anchors on uncertain detections. In
    // dim light, isolated hits can stick lenses to objects in the background.
    if (best.score < 0.70 && weight < 2) continue;
    const [cx,cy,width,height,lx,ly,rx,ry,noseX,noseY,mouthX,mouthY] = average.map(v => v/weight);
    const eyeX = (rx+lx)/2, eyeY = (ry+ly)/2;
    if (eyeX<0 || eyeY<0 || eyeX>1 || eyeY>1 || rx<=lx || width<=0 || height<=0) continue;
    faces.push({
      x:cx - width/2, y:cy - height/2, width, height, eyeX, eyeY,
      angle:Math.atan2(ry-ly,rx-lx), eyeDistance:Math.hypot(rx-lx,ry-ly),
      noseX, noseY, mouthX, mouthY,
    });
  }
  return faces;
}

let setup;
let detector;
self.onmessage = async ({data}) => {
  if(data.bundle){
    setup(data.bundle);
    return;
  }
  const {id,pixels}=data;
  try {
    if(!detector){
      detector=data.local
        ? new Promise(resolve=>{setup=resolve;self.postMessage({loadBundle:true});})
          .then(({weights,kernels})=>buildDetector(weights,kernels))
        : buildDetector();
    }
    const detect = await detector;
    if (!detect) return self.postMessage({id, unavailable:true});
    self.postMessage({id, faces:detect(pixels)});
  } catch {
    self.postMessage({id, unavailable:true});
  }
};
