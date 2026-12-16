import{j as o}from"./vendor-react-SGLyOfVL.js";const m=(s,a,n)=>{if(!s)return null;const t=(typeof s=="string"?s:String(s)).split(`
`);return t.map((p,i)=>o.jsx("span",{style:{display:"block",marginBottom:i<t.length-1?8:0},children:p.split("**").map((l,r)=>r%2===1?o.jsx("strong",{style:{color:a},children:n?n(l,!0):l},r):o.jsx("span",{children:n?n(l,!1):l},r))},i))};export{m as r};
