import { Check, LoaderCircle, X } from 'lucide-react';

const stages = [
  { label: 'Analysis', detail: 'Reading the action' },
  { label: 'Commentary', detail: 'Writing your match call' },
  { label: 'Voice', detail: 'Bringing it to life' },
  { label: 'Render', detail: 'Mixing picture and sound' },
  { label: 'Ready', detail: 'Preparing your finished clip' },
];
const stageIndex: Record<string, number> = {
  upload: -1, queued: -1, analysis: 0, commentary: 1,
  voice: 2, render: 3, delivery: 4, done: 5,
};

export function CreationStages({ stage, status }: { stage: string; status: string }) {
  const current = status === 'completed' ? stages.length : (stageIndex[stage] ?? -1);
  return <ol aria-label="Video creation stages" className="mt-5 grid grid-cols-5 gap-1 border-t border-[#294032] pt-4">
    {stages.map((item, index) => {
      const done = index < current;
      const active = index === current;
      const failed = active && status === 'failed';
      return <li key={item.label} aria-current={active ? 'step' : undefined}
        data-testid={`creation-stage-${item.label.toLowerCase()}`}
        className={`flex min-w-0 flex-col items-center gap-2 rounded-lg py-2 text-center sm:items-start sm:px-2 sm:text-left ${failed ? 'text-[#ff9c91]' : done || active ? 'text-[#d4f24a]' : 'text-[#83968a]'}`}>
        <span className={`grid h-6 w-6 shrink-0 place-items-center rounded-full border ${done || active ? 'border-current' : 'border-[#344c3d]'}`}>
          {failed ? <X size={13} /> : done ? <Check size={13} /> : active ? <LoaderCircle size={13} className="animate-spin" /> : <span className="text-[10px]">{index + 1}</span>}
        </span>
        <span><span className="block text-[10px] font-bold sm:text-xs">{item.label}</span>
          <span className="mt-0.5 block text-[9px] leading-4 text-[#93a598] sm:text-[10px]">{failed ? 'Try again' : done ? 'Complete' : active ? 'Creating' : 'Waiting'}</span>
          {active && !failed && <span className="sr-only">{item.detail}</span>}
        </span>
      </li>;
    })}
  </ol>;
}
