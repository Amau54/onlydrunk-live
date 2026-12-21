const o={traffic:{title:"Trafiquant",hint:"Tu répartis ta mise"},arrest:{title:"Arrestation",hint:"Tu gardes ta mise"},razzia:{title:"Razzia",hint:"Chacun garde sa mise"}},$=Object.keys(o);function d(t,a=!0){return`${t.amount} gorgée${t.amount==="1"?"":"s"}${a&&t.water?" d’eau":""}`}function g(t,a){var l;const{kind:i}=a,r=t.filter(n=>a.kind==="razzia"||a.player===n.name),f=t.filter(n=>!r.includes(n)),e=i==="traffic",s=e&&((l=r[0])==null?void 0:l.amount)==="1",u=e?"distribue":"boit",m=r.map(n=>`${n.name} ${u} ${d(n,!e)}.`),c=e?s?"Donne-la à qui tu veux.":"Donne tout à une personne ou partage.":"";return{kind:i,title:o[i].title,affected:r,others:f,give:e,single:s,action:u,transfer:c,publicText:`${o[i].title}
${m.join(`
`)}${e?`
`+c:""}`}}export{g as d,o as m,d as q,$ as r};
