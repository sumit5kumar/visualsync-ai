import { useState } from "react";
import { useAuth } from "@/_core/hooks/useAuth";
import { Button } from "@/components/ui/button";
import { trpc } from "@/lib/trpc";
import { HardDrive, KeyRound, LoaderCircle, Network, ShieldCheck, TimerReset } from "lucide-react";
import { toast } from "sonner";
const settings = [{ icon: KeyRound, title: "Provider key security", copy: "Your Gemini and Groq keys are encrypted on the server. The studio shows only a masked identifier, verification state, and active status." }, { icon: HardDrive, title: "Project media", copy: "Narration and image files are securely referenced by the project, while the workspace keeps only the information needed to manage them." }, { icon: Network, title: "Local render workflow", copy: "Timeline preparation and final FFmpeg rendering stay on your Windows machine, using the folders selected for the project." }, { icon: ShieldCheck, title: "Timeline safeguards", copy: "Visual timing is derived from narration and requires a continuous, reviewed timeline before a render handoff is available." }];
const queueDelayChoices = [0, 5, 10, 15, 30];

export default function Settings() {
  const { isAuthenticated } = useAuth();
  const utils = trpc.useUtils();
  const queueDelay = trpc.project.queueDelay.useQuery(undefined, { enabled: isAuthenticated });
  const saveQueueDelay = trpc.project.updateQueueDelay.useMutation({
    onSuccess: result => { utils.project.queueDelay.setData(undefined, result.minutes); toast.success(`Queue delay saved: ${result.minutes === 0 ? "next project starts immediately" : `${result.minutes} minute${result.minutes === 1 ? "" : "s"}`}.`); },
    onError: error => toast.error(error.message),
  });
  return <div className="vs-page-enter mx-auto max-w-5xl space-y-6">
    <section className="vs-surface rounded-[1.5rem] p-6 md:p-8"><p className="vs-kicker">Studio settings</p><h1 className="vs-page-title mt-2">Keep your workflow clear and protected.</h1><p className="vs-page-copy mt-3 max-w-3xl">VisualSync keeps analysis, timeline review, and local rendering in a deliberate workflow so you always know what is ready, what needs review, and where the final MP4 will be created.</p></section>
    <section className="vs-surface rounded-[1.5rem] p-6 md:p-8">
      <div className="flex items-start gap-3">
        <span className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-cyan-200/[0.075] text-cyan-200"><TimerReset className="h-5 w-5" /></span>
        <div className="min-w-0">
          <h2 className="font-semibold text-slate-100">Queued project start delay</h2>
          <p className="mt-1.5 max-w-2xl text-sm leading-6 text-slate-500">Projects are processed one after another. After a project reaches Timeline Ready, the next queued project waits this long before it starts. This is one setting for your whole account.</p>
        </div>
      </div>
      {isAuthenticated ? <div className="mt-5 flex flex-wrap items-center gap-2">
        {queueDelayChoices.map(minutes => <Button key={minutes} size="sm" variant={queueDelay.data === minutes ? "default" : "outline"} disabled={saveQueueDelay.isPending} onClick={() => saveQueueDelay.mutate({ minutes })} className={queueDelay.data === minutes ? "h-9 bg-cyan-200 px-4 text-slate-950 hover:bg-cyan-100" : "h-9 border-white/10 px-4 text-slate-300 hover:bg-white/[0.06] hover:text-white"}>{minutes === 0 ? "Start immediately" : `${minutes} min`}</Button>)}
        <QueueDelayCustom onApply={minutes => saveQueueDelay.mutate({ minutes })} disabled={saveQueueDelay.isPending} />
        {saveQueueDelay.isPending ? <span className="inline-flex items-center gap-1.5 text-xs text-slate-400"><LoaderCircle className="h-3.5 w-3.5 animate-spin" />Saving…</span> : null}
      </div> : <p className="mt-5 text-sm text-slate-500">Sign in to change this setting.</p>}
    </section>
    <section className="grid gap-4 md:grid-cols-2">{settings.map(item => <article key={item.title} className="vs-surface-subtle rounded-[1.35rem] p-6"><span className="grid h-10 w-10 place-items-center rounded-xl bg-cyan-200/[0.075] text-cyan-200"><item.icon className="h-5 w-5" /></span><h2 className="mt-4 font-semibold text-slate-100">{item.title}</h2><p className="mt-2 text-sm leading-6 text-slate-500">{item.copy}</p></article>)}</section>
  </div>;
}

function QueueDelayCustom({ onApply, disabled }: { onApply: (minutes: number) => void; disabled: boolean }) {
  const [value, setValue] = useState("");
  const minutes = Number(value);
  const isValid = value.trim() !== "" && Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440;
  return <span className="inline-flex items-center gap-1.5">
    <input aria-label="Custom queue delay in minutes" value={value} onChange={event => setValue(event.target.value.replace(/[^\d]/g, ""))} placeholder="Custom" className="vs-field w-24 px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-600" />
    <span className="text-xs text-slate-500">min</span>
    <Button size="sm" variant="outline" disabled={disabled || !isValid} onClick={() => onApply(minutes)} className="h-8 border-white/10 text-slate-200 hover:bg-white/[0.06] hover:text-white">Apply</Button>
  </span>;
}
