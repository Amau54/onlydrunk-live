/* OnlyDrunk, local SIMD kernels for detector.js (BlazeFace short range v1).
 * Build in this directory with Zig 0.14.1:
 * zig cc -target wasm32-freestanding -O3 -msimd128 -mbulk-memory -nostdlib -Wl,--no-entry -Wl,--export-memory -Wl,--strip-all kernels.c -o kernels.wasm
 * All shapes are fixed by the graph in detector.js, never supplied by a user.
 */
#include <wasm_simd128.h>

#define EXPORT(name) __attribute__((export_name(#name)))
#define load wasm_v128_load
#define store wasm_v128_store
#define vmax wasm_f32x4_pmax
#define splat wasm_f32x4_splat

static unsigned char rgba[128*128*4];
static float model[101390], packed[101390];
static float planes[2][64*64*28], tmp[64*64*28];
static float rgb[131][131][3];  /* zero border for the initial 5×5 kernel */

EXPORT(input) unsigned char* input(void) { return rgba; }
EXPORT(weights) float* weights(void) { return model; }
EXPORT(plane) float* plane(int i) { return planes[i]; }

/* Pack each bank in input-major order once. Consecutive outputs fit SIMD lanes. */
EXPORT(pack) void pack(int start, int n, int m) {
  for (int j=0; j<m; ++j)
    for (int i=0; i<n; ++i)
      packed[start + i*m + j] = model[start + j*n + i];
}

/* Evaluate four pixels × eight output channels per tile. The same weights
 * are shared by all four pixels. Scalar remainder only on the 42-channel layer. */
static void project(const float *src, float *dst, int cells, int start, int n, int m) {
  const float *w = packed+start, *bias = model+start+n*m;
  for (int c=0; c<cells; c+=4, src+=4*n, dst+=4*m) {
    int j=0;
    for (; j+7<m; j+=8) {
      v128_t a[4], b[4];
      for (int p=0; p<4; ++p) { a[p]=load(bias+j); b[p]=load(bias+j+4); }
      for (int k=0; k<n; ++k) {
        const v128_t lo=load(w+k*m+j), hi=load(w+k*m+j+4);
        for (int p=0; p<4; ++p) {
          const v128_t x=splat(src[p*n+k]);
          a[p]=wasm_f32x4_add(a[p],wasm_f32x4_mul(x,lo));
          b[p]=wasm_f32x4_add(b[p],wasm_f32x4_mul(x,hi));
        }
      }
      for (int p=0; p<4; ++p) { store(dst+p*m+j,a[p]); store(dst+p*m+j+4,b[p]); }
    }
    for (int p=0; p<4; ++p) {
      int i=j;
      for (; i+3<m; i+=4) {
        v128_t sum=load(bias+i);
        for (int k=0; k<n; ++k)
          sum=wasm_f32x4_add(sum,wasm_f32x4_mul(splat(src[p*n+k]),load(w+k*m+i)));
        store(dst+p*m+i,sum);
      }
      for (; i<m; ++i) {
        float sum=bias[i];
        for (int k=0; k<n; ++k) sum+=src[p*n+k]*w[k*m+i];
        dst[p*m+i]=sum;
      }
    }
  }
}

EXPORT(first) void first(void) {
  for (int y=0; y<128; ++y)
    for (int x=0; x<128; ++x)
      for (int i=0; i<3; ++i)
        rgb[y+1][x+1][i]=rgba[(128*y+x)*4+i]/127.5f-1;
  for (int y=0; y<64; ++y) {
    for (int x=0; x<64; ++x)
      for (int dy=0; dy<5; ++dy)
        __builtin_memcpy(tmp+75*x+15*dy, rgb[y*2+dy][x*2], 15*sizeof(float));
    project(tmp,planes[0]+y*64*24,64,0,75,24);
  }
  for (int i=0; i<64*64*24; i+=4) {
    float *p=planes[0]+i;
    store(p,vmax(load(p),splat(0)));
  }
}

EXPORT(block) void block(int page, int start, int side, int stride, int n, int m) {
  const int size=side/stride, pad=stride==1;
  const float *src=planes[page], *filter=model+start, *bias=filter+9*n;
  float *dst=planes[1-page];
  // Depthwise 3×3 convolution with zero padding.
  for (int y=0; y<size; ++y) {
    for (int x=0; x<size; ++x) {
      float *out=tmp+(y*size+x)*n;
      __builtin_memcpy(out,bias,n*sizeof(float));
      for (int dy=0; dy<3; ++dy) {
        int row=y*stride+dy-pad;
        if (row<0 || row>=side) continue;
        for (int dx=0; dx<3; ++dx) {
          int col=x*stride+dx-pad;
          if (col<0 || col>=side) continue;
          const float *pixel=src+(row*side+col)*n, *w=filter+(dy*3+dx)*n;
          int i=0;
          for (; i+3<n; i+=4)
            store(out+i,wasm_f32x4_add(load(out+i),wasm_f32x4_mul(load(pixel+i),load(w+i))));
          for (; i<n; ++i) out[i]+=pixel[i]*w[i];
        }
      }
    }
  }
  project(tmp,dst,size*size,start+10*n,n,m);
  // Residual connection: 2×2 max pooling on stride 2, then ReLU.
  for (int y=0; y<size; ++y) {
    for (int x=0; x<size; ++x) {
      float *out=dst+(y*size+x)*m;
      const float *p=src+(y*side+x)*stride*n;
      int i=0;
      for (; i+3<n; i+=4) {
        v128_t v=load(p+i);
        if (stride==2) v=vmax(vmax(v,load(p+i+n)),vmax(load(p+i+side*n),load(p+i+side*n+n)));
        store(out+i,vmax(splat(0),wasm_f32x4_add(v,load(out+i))));
      }
      for (; i<m; ++i) {
        float v=out[i];
        if (i<n) {
          float prev=p[i];
          if (stride==2) {
            if (p[i+n]>prev) prev=p[i+n];
            if (p[i+side*n]>prev) prev=p[i+side*n];
            if (p[i+side*n+n]>prev) prev=p[i+side*n+n];
          }
          v+=prev;
        }
        out[i]=v>0?v:0;
      }
    }
  }
}
