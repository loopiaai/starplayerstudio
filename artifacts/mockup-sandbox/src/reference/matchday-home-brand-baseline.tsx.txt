import { type ReactNode, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import NotFound from '@/pages/not-found';
import { Route, Switch, useLocation, useParams, Link, Router as WouterRouter } from 'wouter';
import { useAuth } from '@workspace/replit-auth-web';
import {
  useUploadCommentaryVideo, useListCommentaryJobs, getListCommentaryJobsQueryKey,
  useCreateCommentaryJob, useGetCommentarySummary, getGetCommentarySummaryQueryKey,
  useListCommentaryVoices, useGetCommentaryJob, getGetCommentaryJobQueryKey,
  useDeleteCommentaryJob, useRetryCommentaryJob, useRegenerateCommentaryJob,
} from '@workspace/api-client-react';
import { useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowDownToLine, ArrowLeft, ArrowUpRight, Check, ChevronDown, Clapperboard, Clock3, FileVideo2, Headphones, LoaderCircle, LockKeyhole, Play, Plus, Radio, RefreshCw, ShieldCheck, Sparkles, Trash2, UploadCloud, Zap } from 'lucide-react';

const queryClient = new QueryClient();

const personalities = [
  { id: 'professional', label: 'Touchline', desc: 'Precise. Tactical. Composed.' },
  { id: 'epic', label: 'Big moment', desc: 'Make every play feel historic.' },
  { id: 'hilarious', label: 'Playful', desc: 'Witty calls with a light touch.' },
  { id: 'savage', label: 'Unfiltered', desc: 'Sharp, fearless match energy.' },
] as const;
const focusModes = [
  { id: 'team', label: 'Whole team', description: 'Follow the build-up, defending, and result as one story.' },
  { id: 'player', label: 'Player spotlight', description: 'Follow one player’s contribution, whether they score or not.' },
] as const;
const playerRoles = [
  { id: 'unspecified', label: 'Not sure / let AI assess' },
  { id: 'goalkeeper', label: 'Goalkeeper' },
  { id: 'defender', label: 'Defender' },
  { id: 'midfielder', label: 'Midfielder' },
  { id: 'forward', label: 'Forward / attacker' },
] as const;
type FocusMode = typeof focusModes[number]['id'];
type PlayerRole = typeof playerRoles[number]['id'];

function AuthGate() {
  const { login } = useAuth();
  return <main className="shell min-h-[100dvh] grid place-items-center p-6">
    <div className="panel max-w-md p-8 text-center">
      <Brand />
      <div className="mx-auto mt-12 grid h-14 w-14 place-items-center rounded-full border border-[#c9e229]/30 bg-[#c9e229]/10 text-[#c9e229]"><LockKeyhole size={24} /></div>
      <p className="eyebrow mt-6">Private test studio</p>
      <h1 className="display mt-2 text-5xl font-bold leading-none">Access the booth.</h1>
      <p className="mt-4 text-sm leading-6 text-[#a6a9ae]">Matchday AI is an internal workspace for authorized football clips and connected commentary voices.</p>
      <button data-testid="button-login" onClick={login} className="btn-primary mt-7 flex h-12 w-full items-center justify-center gap-2 rounded-lg px-5"><ArrowUpRight size={17} /> Sign in to continue</button>
    </div>
  </main>;
}

function Brand() {
  return <Link href="/" className="inline-flex items-center gap-3 text-left" data-testid="link-home">
    <span className="grid h-10 w-10 place-items-center rounded-xl bg-[#c9e229] text-[#14170b]"><Radio size={21} strokeWidth={2.5} /></span>
    <span><span className="display block text-[21px] font-extrabold leading-none tracking-wide">MATCHDAY <i className="not-italic text-[#c9e229]">AI</i></span><span className="mono mt-1 block text-[9px] tracking-[.18em] text-[#8a8f99]">COMMENTARY TEST STUDIO</span></span>
  </Link>;
}

function Header() {
  const { user, logout } = useAuth();
  const label = user?.firstName ? `${user.firstName}${user.lastName ? ` ${user.lastName}` : ''}` : user?.email || 'Studio member';
  return <header className="topbar sticky top-0 z-20 flex items-center justify-between px-4 sm:px-8">
    <Brand />
    <div className="flex items-center gap-3">
      <span className="hidden items-center gap-2 rounded-full border border-[#39402b] bg-[#202419] px-3 py-1.5 text-[10px] font-bold uppercase tracking-[.12em] text-[#d8e982] sm:flex"><span className="h-1.5 w-1.5 rounded-full bg-[#c9e229]" /> Internal</span>
      <span className="hidden max-w-40 truncate text-xs text-[#a6a9ae] sm:block">{label}</span>
      <button data-testid="button-logout" onClick={logout} className="btn-secondary min-h-10 rounded-lg px-3 text-xs font-bold">Sign out</button>
    </div>
  </header>;
}

function formatDuration(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return '—';
  const mins = Math.floor(value / 60);
  return `${mins}:${String(Math.floor(value % 60)).padStart(2, '0')}`;
}
function friendlyError(err: unknown) {
  if (!err) return '';
  const e = err as { message?: string; response?: { data?: { message?: string } } };
  return e.response?.data?.message || e.message || 'Something went wrong. Please try again.';
}
function LoadingRows() { return <div className="space-y-3 p-5">{[0, 1, 2].map(i => <div key={i} className="h-[62px] animate-pulse rounded-lg bg-[#22252c]" />)}</div>; }

function Home() {
  const [, setLocation] = useLocation();
  const qc = useQueryClient();
  const upload = useUploadCommentaryVideo();
  const create = useCreateCommentaryJob();
  const jobsQuery = useListCommentaryJobs({ limit: 20 }, { query: { refetchInterval: 5000 } });
  const summaryQuery = useGetCommentarySummary();
  const voicesQuery = useListCommentaryVoices();
  const [file, setFile] = useState<File | null>(null);
  const [personality, setPersonality] = useState<string>('professional');
  const [voiceId, setVoiceId] = useState('');
  const [playerName, setPlayerName] = useState('');
  const [teamName, setTeamName] = useState('');
  const [focusMode, setFocusMode] = useState<FocusMode>('player');
  const [playerRole, setPlayerRole] = useState<PlayerRole>('unspecified');
  const [playerCue, setPlayerCue] = useState('');
  const [focusNote, setFocusNote] = useState('');
  const [rights, setRights] = useState(false);
  const [drag, setDrag] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const voices = voicesQuery.data?.voices ?? [];
  const selectedVoice = voiceId || voices[0]?.voiceId || '';
  const pending = upload.isPending || create.isPending;
  const chooseFile = (next?: File) => {
    setError('');
    if (!next) return;
    if (!/\.(mp4|mov|m4v)$/i.test(next.name) || !['video/mp4', 'video/quicktime', 'video/x-m4v'].includes(next.type.toLowerCase())) { setError('Choose an MP4 or MOV video file.'); return; }
    setFile(next);
  };
  const startJob = async () => {
    setError('');
    const normalizedPlayerName = playerName.trim();
    const normalizedTeamName = teamName.trim();
    if (!normalizedTeamName || (focusMode === 'player' && !normalizedPlayerName)) {
      setError(focusMode === 'player' ? 'Enter the player and team names for a Player Spotlight.' : 'Enter the team or club name.');
      return;
    }
    if (!file || !selectedVoice || !rights) return;
    try {
      const uploaded = await upload.mutateAsync({ data: { video: file } });
      const job = await create.mutateAsync({ data: { uploadId: uploaded.uploadId, personality: personality as 'professional' | 'epic' | 'hilarious' | 'savage', voiceId: selectedVoice, focusMode, ...(focusMode === 'player' ? { playerName: normalizedPlayerName, playerRole, ...(playerCue.trim() ? { playerCue: playerCue.trim() } : {}) } : {}), ...(focusNote.trim() ? { focusNote: focusNote.trim() } : {}), teamName: normalizedTeamName, rightsConfirmed: true } });
      await Promise.all([
        qc.invalidateQueries({ queryKey: getListCommentaryJobsQueryKey({ limit: 20 }) }),
        qc.invalidateQueries({ queryKey: getGetCommentarySummaryQueryKey() }),
      ]);
      setLocation(`/jobs/${encodeURIComponent(job.id)}`);
    } catch (err) { setError(friendlyError(err)); }
  };
  const summary = summaryQuery.data;
  const jobs = jobsQuery.data?.jobs ?? [];
  return <div className="shell min-h-[100dvh]">
    <Header />
    <main className="mx-auto max-w-[1360px] px-4 pb-16 pt-7 sm:px-8 sm:pt-10">
      <div className="mb-8 flex flex-col justify-between gap-5 sm:flex-row sm:items-end">
        <div className="fade-up">
          <p className="eyebrow flex items-center gap-2"><span className="h-1.5 w-1.5 rounded-full bg-[#c9e229]" /> Production room / 01</p>
          <h1 className="display mt-2 text-[clamp(3.2rem,8vw,6.2rem)] font-extrabold leading-[.84]">Call the <span className="text-[#c9e229]">play.</span></h1>
          <p className="mt-4 max-w-lg text-sm leading-6 text-[#a6a9ae]">Turn an authorized match clip into synchronized commentary. Tune the voice, set the tone, then run it through the pipeline.</p>
        </div>
        <div className="flex items-center gap-2 self-start rounded-full border border-[#31353c] bg-[#171a20] px-3 py-2 text-[10px] font-semibold uppercase tracking-[.12em] text-[#bfc2c6] sm:self-auto"><ShieldCheck size={14} className="text-[#c9e229]" /> Authorized clips only</div>
      </div>
      <section className="mb-7 grid grid-cols-2 gap-3 lg:grid-cols-5">
        <Metric icon={<Clapperboard size={16} />} label="All runs" value={summary?.totalJobs} loading={summaryQuery.isLoading} />
        <Metric icon={<Check size={16} />} label="Rendered" value={summary?.completedJobs} loading={summaryQuery.isLoading} tint />
        <Metric icon={<Activity size={16} />} label="Failed" value={summary?.failedJobs} loading={summaryQuery.isLoading} />
        <Metric icon={<Activity size={16} />} label="In the booth" value={summary?.activeJobs} loading={summaryQuery.isLoading} />
        <Metric icon={<Clock3 size={16} />} label="Avg. generation" value={summary?.averageGenerationSeconds == null ? '—' : `${Math.round(summary.averageGenerationSeconds)}s`} loading={summaryQuery.isLoading} />
      </section>
      {summaryQuery.isError && <InlineError message={`Pipeline totals unavailable: ${friendlyError(summaryQuery.error)}`} />}
      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1.22fr)_minmax(340px,.78fr)]">
        <section className="panel overflow-hidden">
          <div className="flex items-start justify-between border-b border-[#292d35] px-5 py-5 sm:px-7">
            <div><p className="eyebrow">New session</p><h2 className="display mt-1 text-3xl font-bold">Build a call</h2></div>
            <span className="mono rounded-md border border-[#343841] px-2 py-1 text-[10px] text-[#a6a9ae]">01 — 04</span>
          </div>
          <div className="space-y-6 p-5 sm:p-7">
            <div>
              <div className="mb-2 flex items-center justify-between"><label className="eyebrow">01 / Match clip</label><span className="mono text-[10px] text-[#747b86]">MP4 · MOV · M4V</span></div>
              <button type="button" data-testid="button-choose-video" onClick={() => fileRef.current?.click()} onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={e => { e.preventDefault(); setDrag(false); chooseFile(e.dataTransfer.files[0]); }} className={`dropzone ${drag ? 'drag' : ''} flex min-h-[145px] w-full flex-col items-center justify-center rounded-xl px-5 py-6 text-center`}>
                {file ? <><FileVideo2 size={25} className="text-[#c9e229]" /><span className="mt-3 max-w-full truncate text-sm font-bold">{file.name}</span><span className="mono mt-1 text-[10px] text-[#888e99]">{(file.size / 1024 / 1024).toFixed(1)} MB · Select to replace</span></> : <><UploadCloud size={25} className="text-[#c9e229]" /><span className="mt-3 text-sm font-bold">Drop a clip into the booth</span><span className="mt-1 text-xs text-[#858b96]">or browse files · short-form video</span></>}
              </button>
              <input ref={fileRef} className="hidden" type="file" accept=".mp4,.mov,.m4v,video/mp4,video/quicktime,video/x-m4v" data-testid="input-video" onChange={e => chooseFile(e.target.files?.[0])} />
            </div>
            <div>
              <label className="eyebrow mb-3 block">02 / Commentary personality</label>
              <div className="grid grid-cols-2 gap-2">
                {personalities.map((item, i) => <button type="button" data-testid={`button-personality-${item.id}`} key={item.id} onClick={() => setPersonality(item.id)} className={`min-h-[76px] rounded-lg border p-3 text-left transition-colors ${personality === item.id ? 'border-[#c9e229] bg-[#c9e229]/[.07]' : 'border-[#30343d] bg-[#12151a] hover:border-[#545b67]'}`}>
                  <div className="flex items-center justify-between"><span className="display text-xl font-bold">{item.label}</span>{personality === item.id && <Check size={15} className="text-[#c9e229]" />}</div><span className="mt-1 block text-[10px] text-[#9298a2]">{item.desc}</span>
                  <span className="sr-only">{i}</span>
                </button>)}
              </div>
            </div>
            <div>
              <div className="mb-2 flex items-center justify-between"><label className="eyebrow">03 / Connected voice</label>{voicesQuery.isLoading && <span className="mono text-[10px] text-[#838995]">Loading voices…</span>}</div>
              {voicesQuery.isError ? <InlineError message={`Connected voices unavailable: ${friendlyError(voicesQuery.error)}`} /> : voices.length === 0 && !voicesQuery.isLoading ? <div className="rounded-lg border border-dashed border-[#3a3f49] p-4 text-xs text-[#989da6]">No connected voices are available right now.</div> : <div className="flex gap-2">
                <div className="relative min-w-0 flex-1"><select data-testid="select-voice" value={selectedVoice} onChange={e => setVoiceId(e.target.value)} className="field h-12 w-full appearance-none px-4 pr-10 text-sm" disabled={!voices.length}><option value="" disabled>Select a voice</option>{voices.map(v => <option value={v.voiceId} key={v.voiceId}>{v.name} · {v.category}</option>)}</select><ChevronDown size={15} className="pointer-events-none absolute right-4 top-4 text-[#858b96]" /></div>
                {voices.find(v => v.voiceId === selectedVoice)?.previewUrl && <audio controls src={voices.find(v => v.voiceId === selectedVoice)?.previewUrl ?? undefined} className="h-12 w-[120px]" aria-label="Preview selected voice" />}
              </div>}
            </div>
            <section aria-labelledby="story-focus-heading" className="space-y-4">
              <div className="mb-3 flex items-center justify-between"><label id="story-focus-heading" className="eyebrow">04 / Story focus</label><span className="mono text-[9px] uppercase text-[#d8e982]">Choose what matters</span></div>
              <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-labelledby="story-focus-heading">
                {focusModes.map(option => <button type="button" role="radio" aria-checked={focusMode === option.id} data-testid={`button-focus-${option.id}`} key={option.id} onClick={() => setFocusMode(option.id)} className={`min-h-[82px] rounded-lg border p-3 text-left transition-colors ${focusMode === option.id ? 'border-[#c9e229] bg-[#c9e229]/[.07]' : 'border-[#30343d] bg-[#12151a] hover:border-[#545b67]'}`}>
                  <span className="display block text-lg font-bold">{option.label}</span><span className="mt-1 block text-[10px] leading-4 text-[#9298a2]">{option.description}</span>
                </button>)}
              </div>
              <div className="grid gap-3 sm:grid-cols-2">
                {focusMode === 'player' && <>
                  <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3]">Featured player name · Required
                    <input id="input-player-name" data-testid="input-player-name" aria-required="true" required className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={80} placeholder="Enter player name" value={playerName} onChange={e => setPlayerName(e.target.value)} />
                  </label>
                  <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3]">Player role · Helps identify their actions
                    <select data-testid="select-player-role" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" value={playerRole} onChange={e => setPlayerRole(e.target.value as PlayerRole)}>{playerRoles.map(role => <option key={role.id} value={role.id}>{role.label}</option>)}</select>
                  </label>
                  <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3] sm:col-span-2">How to spot them? · Optional
                    <input data-testid="input-player-cue" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={100} placeholder="Example: number 7, red shirt, near-side defender" value={playerCue} onChange={e => setPlayerCue(e.target.value)} />
                  </label>
                </>}
                <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3]">Team or club name · Required
                  <input id="input-team-name" data-testid="input-team-name" aria-required="true" required className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={80} placeholder="Enter team or club name" value={teamName} onChange={e => setTeamName(e.target.value)} />
                </label>
                <label className={`block text-[10px] uppercase tracking-wider text-[#a5aab3] ${focusMode === 'team' ? 'sm:col-span-2' : ''}`}>What should stand out? · Optional
                  <input data-testid="input-focus-note" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={240} placeholder={focusMode === 'team' ? 'Example: patient passing move into the goal' : 'Example: the tackles and through ball, not the scorer'} value={focusNote} onChange={e => setFocusNote(e.target.value)} />
                </label>
              </div>
              <p className="text-[10px] leading-4 text-[#858b96]">{focusMode === 'team' ? 'The commentary follows the collective play. No single scorer is assumed to be the star.' : 'The selected player can be the keeper, defender, creator, or scorer. The goal scorer can be someone else.'}</p>
            </section>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-[#30343d] bg-[#12151a] p-3.5">
              <input data-testid="checkbox-rights" type="checkbox" checked={rights} onChange={e => setRights(e.target.checked)} className="mt-0.5 h-4 w-4 accent-[#c9e229]" />
              <span><span className="block text-xs font-bold">I have rights to this clip and voice.</span><span className="mt-1 block text-[10px] leading-4 text-[#858b96]">Do not upload unlicensed footage or imitate a public figure without permission.</span></span>
            </label>
            {error && <InlineError message={error} />}
            <button data-testid="button-start-processing" onClick={startJob} disabled={pending || !file || !selectedVoice || !rights || voicesQuery.isError} className="btn-primary flex h-[54px] w-full items-center justify-center gap-2 rounded-lg px-5 text-sm uppercase tracking-wide">
              {pending ? <><LoaderCircle size={18} className="animate-spin" />{upload.isPending ? 'Securing clip…' : 'Starting pipeline…'}</> : <><Zap size={17} fill="currentColor" /> Run commentary pipeline</>}
            </button>
            <p className="text-center text-[10px] leading-4 text-[#727985]">Clips are sent to the connected AI and rendering providers. Shotstack returns a temporary public link (up to 24 hours); this server downloads it immediately and never shows that URL. Local test files expire after 7 days and are not durable storage.</p>
          </div>
        </section>
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-[#292d35] px-5 py-5">
            <div><p className="eyebrow">Recent sessions</p><h2 className="display mt-1 text-3xl font-bold">The run sheet</h2></div>
            <span className="mono text-[10px] text-[#89909b]">{jobs.length} {jobs.length === 1 ? 'RUN' : 'RUNS'}</span>
          </div>
          {jobsQuery.isLoading ? <LoadingRows /> : jobsQuery.isError ? <div className="p-5"><InlineError message={`Recent jobs unavailable: ${friendlyError(jobsQuery.error)}`} /><button onClick={() => jobsQuery.refetch()} className="btn-secondary mt-3 h-10 rounded-lg px-4 text-xs font-bold">Retry loading</button></div> : jobs.length === 0 ? <div className="px-6 py-12 text-center"><div className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-[#252922] text-[#c9e229]"><Clapperboard size={20} /></div><p className="display mt-4 text-2xl font-bold">No sessions yet</p><p className="mt-1 text-xs text-[#888e99]">Your test runs will take the field here.</p></div> : <div className="divide-y divide-[#292d35]">
            {jobs.map(job => <Link href={`/jobs/${encodeURIComponent(job.id)}`} key={job.id} data-testid={`link-job-${job.id}`} className="job-row flex min-h-[78px] items-center gap-3 px-5 py-3 transition-colors">
              <div className={`grid h-10 w-10 shrink-0 place-items-center rounded-lg ${job.status === 'completed' ? 'bg-[#c9e229]/10 text-[#c9e229]' : job.status === 'failed' ? 'bg-[#f47568]/10 text-[#f47568]' : 'bg-[#252932] text-[#aeb3bb]'}`}>{job.status === 'completed' ? <Check size={17} /> : job.status === 'failed' ? <Activity size={17} /> : <LoaderCircle size={17} className={job.status === 'processing' || job.status === 'queued' ? 'animate-spin' : ''} />}</div>
              <div className="min-w-0 flex-1"><p className="truncate text-xs font-bold">{job.fileName}</p><p className="mt-1 truncate text-[10px] capitalize text-[#868c96]">{job.personality} · {job.voiceName}</p></div>
              <div className="hidden w-20 sm:block"><div className="meter h-1 overflow-hidden rounded-full"><span className="block h-full rounded-full" style={{ width: `${job.progress}%` }} /></div><span className="mono mt-1 block text-[9px] text-[#828893]">{job.progress}%</span></div>
              <StatusTag status={job.status} />
              <ArrowUpRight size={15} className="shrink-0 text-[#737984]" />
            </Link>)}
          </div>}
        </section>
      </div>
      <footer className="mt-7 flex flex-wrap items-center justify-between gap-3 border-t border-[#282b31] pt-4 text-[10px] text-[#727985]"><span className="flex items-center gap-2"><Headphones size={13} /> Connected providers power voice and video generation.</span><span className="mono tracking-wide">MATCHDAY AI / INTERNAL QA</span></footer>
    </main>
  </div>;
}

function Metric({ icon, label, value, loading, tint }: { icon: ReactNode; label: string; value?: number | string; loading: boolean; tint?: boolean }) {
  return <div className="panel flex min-h-[92px] items-center gap-3 px-4 py-4 sm:px-5">
    <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-lg ${tint ? 'bg-[#c9e229]/10 text-[#c9e229]' : 'bg-[#252932] text-[#b2b6bf]'}`}>{icon}</span>
    <div className="min-w-0"><p className="eyebrow truncate">{label}</p>{loading ? <div className="mt-2 h-6 w-12 animate-pulse rounded bg-[#292d35]" /> : <p className="display mt-0.5 text-3xl font-bold leading-none">{value ?? '—'}</p>}</div>
  </div>;
}
function InlineError({ message }: { message: string }) { return <div role="alert" className="rounded-lg border border-[#733c38] bg-[#3a201f] px-3 py-2.5 text-xs leading-5 text-[#ffb3a8]">{message}</div>; }
function StatusTag({ status }: { status: string }) {
  const cls = status === 'completed' ? 'text-[#d8e982] bg-[#c9e229]/10' : status === 'failed' ? 'text-[#ff9c91] bg-[#f47568]/10' : 'text-[#b5bbc4] bg-[#292d35]';
  return <span className={`rounded px-2 py-1 text-[9px] font-bold uppercase tracking-[.09em] ${cls}`}>{status}</span>;
}

function JobDetail() {
  const { jobId = '' } = useParams<{ jobId: string }>();
  const qc = useQueryClient();
  const [, setLocation] = useLocation();
  const jobQuery = useGetCommentaryJob(jobId, { query: { queryKey: getGetCommentaryJobQueryKey(jobId), enabled: !!jobId, refetchInterval: 3000 } });
  const voicesQuery = useListCommentaryVoices();
  const del = useDeleteCommentaryJob();
  const retry = useRetryCommentaryJob();
  const regenerate = useRegenerateCommentaryJob();
  const [regenOpen, setRegenOpen] = useState(false);
  const [personality, setPersonality] = useState('professional');
  const [voiceId, setVoiceId] = useState('');
  const [playerName, setPlayerName] = useState('');
  const [teamName, setTeamName] = useState('');
  const [focusMode, setFocusMode] = useState<FocusMode>('player');
  const [playerRole, setPlayerRole] = useState<PlayerRole>('unspecified');
  const [playerCue, setPlayerCue] = useState('');
  const [focusNote, setFocusNote] = useState('');
  const [error, setError] = useState('');
  const job = jobQuery.data;
  const voices = voicesQuery.data?.voices ?? [];
  const busy = del.isPending || retry.isPending || regenerate.isPending;
  const refreshLists = async () => Promise.all([
    qc.invalidateQueries({ queryKey: getListCommentaryJobsQueryKey({ limit: 20 }) }),
    qc.invalidateQueries({ queryKey: getGetCommentarySummaryQueryKey() }),
    qc.invalidateQueries({ queryKey: getGetCommentaryJobQueryKey(jobId) }),
  ]);
  const onDelete = async () => {
    if (!window.confirm('Delete this job and its local output? The source clip is kept only if another variation uses it. Provider retention is managed separately. This cannot be undone.')) return;
    setError('');
    try { await del.mutateAsync({ jobId }); await refreshLists(); setLocation('/'); } catch (e) { setError(friendlyError(e)); }
  };
  const onRetry = async () => {
    setError('');
    try { await retry.mutateAsync({ jobId }); await refreshLists(); } catch (e) { setError(friendlyError(e)); }
  };
  const onRegenerate = async () => {
    if (!voiceId) return;
    setError('');
    if (!teamName.trim() || (focusMode === 'player' && !playerName.trim())) {
      setError(focusMode === 'player' ? 'Enter the player and team names for a Player Spotlight.' : 'Enter the team or club name.');
      return;
    }
    try { const next = await regenerate.mutateAsync({ jobId, data: { personality: personality as 'professional' | 'epic' | 'hilarious' | 'savage', voiceId, focusMode, ...(focusMode === 'player' ? { playerName: playerName.trim(), playerRole, ...(playerCue.trim() ? { playerCue: playerCue.trim() } : {}) } : {}), ...(focusNote.trim() ? { focusNote: focusNote.trim() } : {}), teamName: teamName.trim() } }); await refreshLists(); setRegenOpen(false); setLocation(`/jobs/${encodeURIComponent(next.id)}`); } catch (e) { setError(friendlyError(e)); }
  };
  if (jobQuery.isLoading) return <div className="shell min-h-[100dvh]"><Header /><main className="mx-auto max-w-5xl p-5 pt-10"><div className="h-8 w-32 animate-pulse rounded bg-[#292d35]" /><div className="panel mt-7 h-72 animate-pulse" /><div className="panel mt-5 h-48 animate-pulse" /></main></div>;
  if (jobQuery.isError || !job) return <div className="shell min-h-[100dvh]"><Header /><main className="mx-auto max-w-5xl p-5 pt-10"><Link href="/" className="btn-secondary inline-flex h-10 items-center gap-2 rounded-lg px-4 text-xs font-bold"><ArrowLeft size={15} /> Run sheet</Link><div className="panel mt-7 p-6"><InlineError message={`Could not load this job: ${friendlyError(jobQuery.error)}`} /><button data-testid="button-retry-load" onClick={() => jobQuery.refetch()} className="btn-secondary mt-4 h-10 rounded-lg px-4 text-xs font-bold">Retry</button></div></main></div>;
  const stageSequence = ['upload', 'queued', 'analysis', 'commentary', 'voice', 'render', 'delivery', 'done'];
  const stageIndex = stageSequence.indexOf(job.stage);
  const created = new Date(job.createdAt);
  return <div className="shell min-h-[100dvh]">
    <Header />
    <main className="mx-auto max-w-[1280px] px-4 pb-16 pt-6 sm:px-8 sm:pt-9">
      <Link href="/" className="inline-flex min-h-10 items-center gap-2 text-xs font-bold text-[#a2a7b0] hover:text-[#c9e229]" data-testid="link-back-jobs"><ArrowLeft size={15} /> Back to run sheet</Link>
      <div className="mt-5 flex flex-col justify-between gap-5 border-b border-[#2a2d34] pb-6 sm:flex-row sm:items-end">
        <div className="min-w-0"><p className="eyebrow">Session / {job.id.slice(0, 8)}</p><h1 className="display mt-1 break-all text-[clamp(2.7rem,7vw,5rem)] font-extrabold leading-[.9]">{job.fileName}</h1><div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] text-[#9399a3]"><span className="capitalize">{job.personality} delivery</span><span className="h-1 w-1 rounded-full bg-[#555b65]" /><span>{job.voiceName}</span><span className="h-1 w-1 rounded-full bg-[#555b65]" /><span>{Number.isNaN(created.getTime()) ? '—' : created.toLocaleString()}</span></div></div>
        <div className="flex flex-wrap gap-2">
          {job.status === 'failed' && <button data-testid="button-retry-job" disabled={busy} onClick={onRetry} className="btn-primary inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-xs font-extrabold"><RefreshCw size={15} /> {retry.isPending ? 'Retrying…' : 'Retry run'}</button>}
          {job.status === 'completed' && <button data-testid="button-open-regenerate" onClick={() => { setVoiceId(voices[0]?.voiceId ?? ''); setPersonality(job.personality); setFocusMode(job.focusMode ?? (job.playerName ? 'player' : 'team')); setPlayerName(job.playerName ?? ''); setTeamName(job.teamName ?? ''); setPlayerRole((job.playerRole as PlayerRole | null) ?? 'unspecified'); setPlayerCue(job.playerCue ?? ''); setFocusNote(job.focusNote ?? ''); setRegenOpen(v => !v); }} className="btn-secondary inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-xs font-bold"><Sparkles size={15} /> New variation</button>}
          <button data-testid="button-delete-job" disabled={busy} onClick={onDelete} className="btn-secondary inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-xs font-bold text-[#ff9d91]"><Trash2 size={15} /> Delete</button>
        </div>
      </div>
      {error && <div className="mt-4"><InlineError message={error} /></div>}
      {regenOpen && <div className="panel mt-5 space-y-4 p-4">
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Variation story focus">
          {focusModes.map(option => <button type="button" role="radio" aria-checked={focusMode === option.id} data-testid={`button-regen-focus-${option.id}`} key={option.id} onClick={() => setFocusMode(option.id)} className={`min-h-[68px] rounded-lg border p-3 text-left transition-colors ${focusMode === option.id ? 'border-[#c9e229] bg-[#c9e229]/[.07]' : 'border-[#30343d] bg-[#12151a] hover:border-[#545b67]'}`}>
            <span className="display block text-base font-bold">{option.label}</span><span className="mt-1 block text-[10px] text-[#9298a2]">{option.description}</span>
          </button>)}
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {focusMode === 'player' && <>
            <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3]">Featured player name · Required
              <input data-testid="input-regen-player-name" aria-required="true" required className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={80} value={playerName} onChange={e => setPlayerName(e.target.value)} />
            </label>
            <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3]">Player role
              <select data-testid="select-regen-player-role" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" value={playerRole} onChange={e => setPlayerRole(e.target.value as PlayerRole)}>{playerRoles.map(role => <option key={role.id} value={role.id}>{role.label}</option>)}</select>
            </label>
            <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3]">Visual cue · Optional
              <input data-testid="input-regen-player-cue" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={100} placeholder="Number, kit colour, position" value={playerCue} onChange={e => setPlayerCue(e.target.value)} />
            </label>
          </>}
          <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3]">Team or club name · Required
            <input data-testid="input-regen-team-name" aria-required="true" required className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={80} value={teamName} onChange={e => setTeamName(e.target.value)} />
          </label>
          <label className="block text-[10px] uppercase tracking-wider text-[#a5aab3] sm:col-span-2">What should stand out? · Optional
            <input data-testid="input-regen-focus-note" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={240} placeholder="Example: saves, tackles, through balls, or the whole build-up" value={focusNote} onChange={e => setFocusNote(e.target.value)} />
          </label>
          <div className="flex flex-col justify-end gap-2"><div><label className="eyebrow mb-2 block">New personality</label><select data-testid="select-regen-personality" className="field h-11 w-full px-3 text-sm" value={personality} onChange={e => setPersonality(e.target.value)}>{personalities.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}</select></div><button data-testid="button-regenerate-job" disabled={!voiceId || !teamName.trim() || (focusMode === 'player' && !playerName.trim()) || busy} onClick={onRegenerate} className="btn-primary mt-2 h-11 rounded-lg px-5 text-xs font-extrabold">{regenerate.isPending ? 'Creating…' : 'Create variation'}</button></div>
        </div>
        <p className="text-[10px] leading-4 text-[#858b96]">{focusMode === 'team' ? 'This variation tells the team story without assuming a single scorer is the star.' : 'This variation follows the selected player through any verified contribution, not only a goal.'}</p>
        {voicesQuery.isError && <InlineError message={`Voices unavailable: ${friendlyError(voicesQuery.error)}`} />}
      </div>}
      <div className="mt-6 grid items-start gap-5 lg:grid-cols-[minmax(0,1.15fr)_minmax(320px,.85fr)]">
        <div className="space-y-5">
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#292d35] px-5 py-4"><div><p className="eyebrow">Pipeline status</p><h2 className="display text-2xl font-bold">{job.stage === 'done' ? 'Delivered to the booth' : job.stage}</h2></div><StatusTag status={job.status} /></div>
            <div className="p-5">
              <div className="flex items-end justify-between"><span className="display text-5xl font-bold">{job.progress}<span className="text-2xl text-[#858b96]">%</span></span><span className="mono text-[10px] uppercase text-[#9298a2]">{job.stage} stage</span></div>
              <div className="meter mt-3 h-2 overflow-hidden rounded-full"><span className="block h-full rounded-full transition-all duration-500" style={{ width: `${Math.max(0, Math.min(job.progress, 100))}%` }} /></div>
              <div className="mt-5 grid grid-cols-4 gap-2 sm:grid-cols-8">{stageSequence.map((stage, i) => <div key={stage} className="min-w-0"><span className={`mb-2 block h-1 rounded-full ${i <= stageIndex ? 'bg-[#c9e229]' : 'bg-[#333740]'}`} /><span className={`mono block truncate text-[8px] uppercase ${i === stageIndex ? 'text-[#d8e982]' : 'text-[#747b86]'}`}>{stage}</span></div>)}</div>
              {job.errorMessage && <InlineError message={job.errorMessage} />}
            </div>
          </section>
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#292d35] px-5 py-4"><div><p className="eyebrow">Computer vision · {job.focusMode === 'team' ? 'Team story' : 'Player spotlight'}</p><h2 className="display text-2xl font-bold">Detected moments</h2></div><span className="mono text-[10px] text-[#8f96a0]">{job.events.length} EVENTS</span></div>
            {job.events.length ? <div className="divide-y divide-[#292d35]">{job.events.map((event, i) => <div key={`${event.kind}-${event.timestampSeconds}-${i}`} data-testid={`event-${i}`} className="flex gap-4 px-5 py-4"><span className="mono mt-0.5 shrink-0 text-xs text-[#c9e229]">{formatDuration(event.timestampSeconds)}</span><div className="min-w-0 flex-1"><p className="text-xs font-bold capitalize">{event.kind.replaceAll('_', ' ')}</p><p className="mt-1 text-xs leading-5 text-[#9da2ab]">{event.description}</p>{event.actorRole === 'featured' && <span className="mono mt-2 inline-block rounded bg-[#c9e229]/10 px-2 py-1 text-[9px] uppercase text-[#d8e982]">Featured player</span>}{event.recipientRole === 'featured' && <span className="mono mt-2 ml-2 inline-block rounded bg-[#c9e229]/10 px-2 py-1 text-[9px] uppercase text-[#d8e982]">Receiver is featured player</span>}</div><span className="mono shrink-0 text-[10px] text-[#858b96]">{Math.round(event.confidence * 100)}%</span></div>)}</div> : <div className="px-5 py-8 text-center text-xs text-[#858b96]">{job.status === 'failed' ? 'Event analysis did not complete.' : 'Event detections will appear as analysis progresses.'}</div>}
          </section>
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#292d35] px-5 py-4"><div><p className="eyebrow">Voice track</p><h2 className="display text-2xl font-bold">Commentary segments</h2></div><span className="mono text-[10px] text-[#8f96a0]">{job.segments.length} LINES</span></div>
            {job.segments.length ? <div className="divide-y divide-[#292d35]">{job.segments.map((seg, i) => <div key={`${seg.startSeconds}-${i}`} data-testid={`segment-${i}`} className="flex gap-4 px-5 py-4"><span className="mono mt-0.5 shrink-0 text-xs text-[#c9e229]">{formatDuration(seg.startSeconds)}</span><div className="min-w-0 flex-1"><p className="text-sm leading-6 text-[#e5e2d9]">“{seg.spokenText}”</p><p className="mono mt-2 text-[9px] uppercase tracking-wider text-[#858b96]">{seg.delivery} · {seg.targetDurationSeconds}s target</p></div></div>)}</div> : <div className="px-5 py-8 text-center text-xs text-[#858b96]">{job.status === 'failed' ? 'No commentary segments were generated.' : 'Commentary will appear here once it is ready.'}</div>}
          </section>
        </div>
        <aside className="space-y-5">
          <section className="panel overflow-hidden">
            <div className="flex items-center justify-between border-b border-[#292d35] px-5 py-4"><div><p className="eyebrow">Final cut</p><h2 className="display text-2xl font-bold">Video preview</h2></div><Clapperboard size={17} className="text-[#c9e229]" /></div>
            <div className="relative aspect-video overflow-hidden bg-[#0c0e12]">
              {job.resultVideoUrl ? <video data-testid="video-result" src={job.resultVideoUrl} controls playsInline className="h-full w-full object-contain" /> : <div className="absolute inset-0 grid place-items-center bg-[radial-gradient(ellipse_at_50%_90%,rgba(201,226,41,.13),transparent_60%),linear-gradient(140deg,#171b1d,#0d0f13_65%)]">
                <div className="absolute inset-0 opacity-25" style={{ backgroundImage: 'linear-gradient(transparent 49%,rgba(255,255,255,.12) 50%,transparent 51%),linear-gradient(90deg,transparent 49%,rgba(255,255,255,.12) 50%,transparent 51%)', backgroundSize: '44px 44px' }} />
                <div className="relative text-center"><div className="mx-auto grid h-12 w-12 place-items-center rounded-full border border-[#c9e229]/40 bg-[#c9e229]/10 text-[#c9e229]">{job.status === 'completed' ? <Play size={19} fill="currentColor" /> : <LoaderCircle size={19} className={job.status === 'processing' || job.status === 'queued' ? 'animate-spin' : ''} />}</div><p className="display mt-3 text-2xl font-bold">{job.status === 'completed' ? 'Preview unavailable' : job.status === 'failed' ? 'Render halted' : 'In the edit suite'}</p><p className="mt-1 text-[10px] text-[#9096a0]">{job.status === 'completed' ? 'No result video URL was returned.' : `${job.progress}% · ${job.stage}`}</p></div>
              </div>}
            </div>
            <div className="grid grid-cols-3 divide-x divide-[#2b2e36] border-t border-[#292d35]">
              <Meta label="Duration" value={formatDuration(job.durationSeconds)} /><Meta label="Resolution" value={job.width && job.height ? `${job.width}×${job.height}` : '—'} /><Meta label="Frame rate" value={job.frameRate ? `${job.frameRate} fps` : '—'} />
            </div>
            {job.resultVideoUrl && <a href={job.resultVideoUrl} download className="btn-secondary flex h-11 items-center justify-center gap-2 border-t border-[#292d35] text-xs font-bold"><ArrowDownToLine size={15} /> Download render</a>}
          </section>
          <section className="panel p-5">
            <p className="eyebrow">Session details</p>
            <div className="mt-4 space-y-3">
              <DetailLine label="Story focus" value={job.focusMode === 'team' ? 'Whole team' : 'Player spotlight'} />
              {job.focusMode === 'player' && <DetailLine label="Featured player" value={job.playerName || 'Not specified'} />}
              {job.focusMode === 'player' && job.playerRole && job.playerRole !== 'unspecified' && <DetailLine label="Player role" value={job.playerRole} />}
              {job.focusMode === 'player' && job.playerCue && <DetailLine label="Visual cue" value={job.playerCue} />}
              <DetailLine label="Team" value={job.teamName || 'Not specified'} />
              {job.focusNote && <DetailLine label="Requested focus" value={job.focusNote} />}
              <DetailLine label="Voice" value={job.voiceName} />
              <DetailLine label="Clip length" value={formatDuration(job.durationSeconds)} />
              <DetailLine label="Last updated" value={Number.isNaN(new Date(job.updatedAt).getTime()) ? '—' : new Date(job.updatedAt).toLocaleTimeString()} />
            </div>
          </section>
          {voicesQuery.isError && <InlineError message={`Connected voices unavailable: ${friendlyError(voicesQuery.error)}`} />}
        </aside>
      </div>
    </main>
  </div>;
}
function Meta({ label, value }: { label: string; value: string }) { return <div className="px-3 py-3 text-center"><p className="eyebrow text-[8px]">{label}</p><p className="mono mt-1 text-[11px]">{value}</p></div>; }
function DetailLine({ label, value }: { label: string; value: string }) { return <div className="flex items-center justify-between gap-4 text-xs"><span className="text-[#858b96]">{label}</span><span className="max-w-[65%] truncate text-right font-semibold text-[#e5e2d9]">{value}</span></div>; }

function Router() {
  const { isLoading, isAuthenticated } = useAuth();
  if (isLoading) return <main className="shell min-h-[100dvh] p-5"><div className="mx-auto max-w-6xl"><div className="h-[70px] animate-pulse border-b border-[#292d35]" /><div className="mt-10 h-24 w-2/3 animate-pulse rounded bg-[#20232a]" /><div className="mt-8 grid gap-4 sm:grid-cols-4"><div className="h-24 animate-pulse rounded-xl bg-[#1a1d23]" /><div className="h-24 animate-pulse rounded-xl bg-[#1a1d23]" /><div className="h-24 animate-pulse rounded-xl bg-[#1a1d23]" /><div className="h-24 animate-pulse rounded-xl bg-[#1a1d23]" /></div></div></main>;
  if (!isAuthenticated) return <AuthGate />;
  return (
    // Keep a shared shell (sidebar, navbar) outside the boundary so it
    // survives a page crash.
    <RoutedErrorBoundary>
      <Switch>
        <Route path="/" component={Home} />
        <Route path="/jobs/:jobId" component={JobDetail} />
        <Route component={NotFound} />
      </Switch>
    </RoutedErrorBoundary>
  );
}

function RoutedErrorBoundary({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return <ErrorBoundary resetKey={location}>{children}</ErrorBoundary>;
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
          <Router />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
