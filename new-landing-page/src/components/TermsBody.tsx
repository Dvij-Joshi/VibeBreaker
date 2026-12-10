import { terms } from "@/content";

export function TermsBody() {
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  const flush = () => { if (list.length) { const l = list; blocks.push(<ul key={blocks.length} className="list-disc pl-6 space-y-2 my-3">{l.map(x => <li key={x}>{x}</li>)}</ul>); list = []; } };
  terms.split("\n").forEach(line => {
    if (line.startsWith("- ")) { list.push(line.slice(2)); return; }
    flush();
    if (line.startsWith("## ")) blocks.push(<h2 key={blocks.length} className="text-base font-bold mt-6 mb-2">{line.slice(3)}</h2>);
    else blocks.push(<p key={blocks.length} className="my-3 leading-6">{line}</p>);
  });
  flush();
  return <div className="text-sm">{blocks}</div>;
}
