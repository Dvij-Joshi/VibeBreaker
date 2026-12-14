import { createFileRoute, Link } from "@tanstack/react-router";
import { colophonRules } from "@/content";

export const Route = createFileRoute("/colophon")({
  head: () => ({
    meta: [
      { title: "Behind the design — VibeBreaker" },
      { name: "description", content: "The palette, agent symbols, typography and motion behind the VibeBreaker field guide." },
      { property: "og:title", content: "Behind the design — VibeBreaker" },
      { property: "og:description", content: "A light engineering field guide with bespoke agents and purposeful motion." },
      { property: "og:type", content: "article" },
      { property: "og:url", content: "https://vibebreaker.vercel.app/colophon" },
      { name: "twitter:card", content: "summary" },
    ],
    links: [{ rel: "canonical", href: "https://vibebreaker.vercel.app/colophon" }],
  }),
  component: Colophon,
});
function Colophon() {
  return <main className="section-wrap" style={{maxWidth:1000,paddingTop:60,paddingBottom:90}}>
    <Link to="/" className="text-link">← Back to VibeBreaker</Link>
    <p className="eyebrow" style={{marginTop:60}}>THE MAKING OF / FIELD NOTES — 001</p>
    <h1 style={{fontSize:"clamp(3rem,7vw,6rem)"}}>Behind the design.</h1>
    <ol style={{listStyle:"none",padding:0,marginTop:60}}>{colophonRules.map(([t,d],i)=><li key={t} className="problem-line"><span>0{i+1}</span><div><h3>{t}</h3><p style={{maxWidth:620}}>{d}</p></div></li>)}</ol>
    <h2 style={{fontSize:36,marginTop:65}}>Four colours. One identity.</h2>
    <div style={{display:"grid",gridTemplateColumns:"repeat(4,1fr)",marginTop:25}}>{[["Charcoal","bg-ink","#222831"],["Graphite","bg-tide","#393E46"],["Warm yellow","bg-signal","#FFD369"],["Paper grey","bg-paper","#EEEEEE"]].map(([n,c,h])=><div key={n}><div className={`${c} h-24 border border-border`}/><p className="font-mono text-xs mt-3">{h}</p><p className="text-xs mt-2">{n}</p></div>)}</div>
    <h2 style={{fontSize:36,marginTop:65}}>Type & motion.</h2>
    <p className="text-sm text-muted-foreground leading-7 mt-5">Bricolage Grotesque gives the headlines their voice. DM Sans keeps the explanations clear. JetBrains Mono is reserved for engineering labels. GSAP and ScrollTrigger choreograph the opening and the agent hand-offs. Reduced-motion visitors get a complete, still page. Every workflow and inspection visual is an illustration, not a live testing result.</p>
  </main>;
}
