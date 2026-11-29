import { type ReactNode, useEffect, useRef, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from '@/components/error-boundary';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import { LanguageSelect, languageLabel, type CommentaryLanguage } from '@/components/commentary-language';
import { CreationStages } from '@/components/creation-stages';
import NotFound from '@/pages/not-found';
import { Route, Switch, useLocation, useParams, Link, Router as WouterRouter } from 'wouter';
import { useAuth } from '@workspace/replit-auth-web';
import {
  useRequestCommentaryUpload, useCompleteCommentaryUpload, useListCommentaryJobs, getListCommentaryJobsQueryKey,
  useCreateCommentaryJob, getGetCommentarySummaryQueryKey,
  useListCommentaryVoices, useGetCommentaryJob, getGetCommentaryJobQueryKey,
  useDeleteCommentaryJob, useRetryCommentaryJob, useRegenerateCommentaryJob, useRenameCommentaryJob,
} from '@workspace/api-client-react';
import { useQueryClient } from '@tanstack/react-query';
import { Activity, ArrowDownToLine, ArrowLeft, ArrowUpRight, Check, ChevronDown, Clapperboard, FileVideo2, Headphones, LoaderCircle, Mic, Pause, Pencil, Play, RefreshCw, Share, Sparkles, Star, Trash2, UploadCloud, Users } from 'lucide-react';

const queryClient = new QueryClient();

const personalities = [
  { id: 'professional', label: 'Classic', desc: 'Straight match call, with your voice’s own energy.' },
  { id: 'epic', label: 'Big Moment', desc: 'Build-up, then an explosive reaction.' },
  { id: 'hilarious', label: 'Playful', desc: 'Warm, witty, made to smile.' },
  { id: 'savage', label: 'Bold', desc: 'Loud, sharp, full of swagger.' },
] as const;
const focusModes = [
  { id: 'team', label: 'Whole team', description: 'The whole side is the story, from build-up to finish.' },
  { id: 'player', label: 'Player spotlight', description: 'One player is the hero, whether they score or not.' },
] as const;
const playerRoles = [
  { id: 'unspecified', label: 'Not sure' },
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
    <div className="panel fade-up max-w-md p-8 text-center">
      <Brand />
      <h1 className="display mt-10 text-5xl font-extrabold leading-[.9]">Your clip.<br /><span className="text-[#d4f24a]">Big-match commentary.</span></h1>
      <p className="mt-4 text-sm leading-6 text-[#b4c2b8]">Turn a moment from the pitch into commentary starring the player or team you care about. Sign in to get started.</p>
      <button data-testid="button-login" onClick={login} className="btn-primary mt-7 flex h-12 w-full items-center justify-center gap-2 rounded-xl px-5"><ArrowUpRight size={17} /> Sign in to continue</button>
    </div>
  </main>;
}

function Brand() {
  return <Link href="/" className="inline-flex items-center gap-2.5 text-left" data-testid="link-home">
    <span className="grid h-9 w-9 place-items-center rounded-full bg-[#d4f24a] text-[#0d1a12]"><Star size={18} strokeWidth={2.5} fill="currentColor" /></span>
    <span className="display block text-[22px] font-extrabold leading-none tracking-wide">STAR PLAYER <i className="not-italic text-[#d4f24a]">AI</i></span>
  </Link>;
}

function Header() {
  const { user, logout } = useAuth();
  const label = user?.firstName ? `${user.firstName}${user.lastName ? ` ${user.lastName}` : ''}` : user?.email || '';
  return <header className="topbar sticky top-0 z-20 flex items-center justify-between px-4 sm:px-8">
    <Brand />
    <div className="flex items-center gap-3">
      {label && <span className="hidden max-w-40 truncate text-xs text-[#a5b6aa] sm:block">{label}</span>}
      <button data-testid="button-logout" onClick={logout} className="btn-secondary min-h-10 rounded-lg px-3 text-xs font-bold">Sign out</button>
    </div>
  </header>;
}

function formatDuration(value?: number | null) {
  if (value == null || !Number.isFinite(value)) return '—';
  const mins = Math.floor(value / 60);
  return `${mins}:${String(Math.floor(value % 60)).padStart(2, '0')}`;
}

const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MIN_VIDEO_SECONDS = 10;
const MAX_VIDEO_SECONDS = 30;

function readClipDuration(file: File): Promise<number | null> {
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.preload = 'metadata';

  return new Promise(resolve => {
    let settled = false;
    const finish = (duration: number | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      video.onloadedmetadata = null;
      video.onerror = null;
      video.removeAttribute('src');
      URL.revokeObjectURL(url);
      resolve(duration);
    };

    const timeout = window.setTimeout(() => finish(null), 8000);
    video.onloadedmetadata = () => finish(Number.isFinite(video.duration) ? video.duration : null);
    video.onerror = () => finish(null);
    video.src = url;
    video.load();
  });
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
  const upload = useRequestCommentaryUpload();
  const completeUpload = useCompleteCommentaryUpload();
  const [uploadingBytes, setUploadingBytes] = useState(false);
  const create = useCreateCommentaryJob();
  const jobsQuery = useListCommentaryJobs({ limit: 20 }, { query: { refetchInterval: 5000 } });
  const voicesQuery = useListCommentaryVoices();
  const [file, setFile] = useState<File | null>(null);
  const [personality, setPersonality] = useState<string>('professional');
  const [language, setLanguage] = useState<CommentaryLanguage>('en');
  const [voiceId, setVoiceId] = useState('');
  const [playerName, setPlayerName] = useState('');
  const [teamName, setTeamName] = useState('');
  const [focusMode, setFocusMode] = useState<FocusMode>('player');
  const [playerRole, setPlayerRole] = useState<PlayerRole>('unspecified');
  const [playerCue, setPlayerCue] = useState('');
  const [focusNote, setFocusNote] = useState('');
  const [extrasOpen, setExtrasOpen] = useState(false);
  const [rights, setRights] = useState(false);
  const [drag, setDrag] = useState(false);
  const [checkingClip, setCheckingClip] = useState(false);
  const [error, setError] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const durationCheckRef = useRef(0);
  const voices = (voicesQuery.data?.voices ?? []).filter(voice => voice.languages.includes(language));
  const selectedVoice = voices.some(voice => voice.voiceId === voiceId) ? voiceId : voices[0]?.voiceId || '';
  const selectedVoiceObj = voices.find(v => v.voiceId === selectedVoice);
  const uploading = upload.isPending || uploadingBytes || completeUpload.isPending;
  const pending = uploading || create.isPending;
  const namesReady = !!teamName.trim() && (focusMode === 'team' || !!playerName.trim());
  const chooseFile = async (next?: File) => {
    setError('');
    if (!next) return;
    const checkId = ++durationCheckRef.current;
    setFile(null);
    setCheckingClip(false);
    if (!/\.(mp4|mov|m4v)$/i.test(next.name) || !['video/mp4', 'video/quicktime', 'video/x-m4v'].includes(next.type.toLowerCase())) { setError('This video format is not supported. Choose a recent iPhone or Android camera video.'); return; }
    if (next.size > MAX_VIDEO_BYTES) { setError('This video is over the 100 MB upload limit. Choose a smaller video.'); return; }

    setCheckingClip(true);
    const duration = await readClipDuration(next);
    if (checkId !== durationCheckRef.current) return;
    setCheckingClip(false);
    if (duration !== null && (duration < MIN_VIDEO_SECONDS || duration > MAX_VIDEO_SECONDS)) {
      setError('Choose a clip between 10 and 30 seconds long (max 30 seconds).');
      return;
    }
    setFile(next);
  };
  const startJob = async () => {
    setError('');
    const normalizedPlayerName = playerName.trim();
    const normalizedTeamName = teamName.trim();
    if (!normalizedTeamName || (focusMode === 'player' && !normalizedPlayerName)) {
      setError(focusMode === 'player' ? 'Add the player and team names so the commentary knows who to follow.' : 'Add the team or club name.');
      return;
    }
    if (!file || !selectedVoice || !rights) return;
    try {
      const session = await upload.mutateAsync({
        data: { name: file.name.slice(0, 180), size: file.size, contentType: file.type.toLowerCase() as 'video/mp4' | 'video/quicktime' | 'video/x-m4v' },
      });
      setUploadingBytes(true);
      try {
        const put = await fetch(session.uploadURL, {
          method: 'PUT',
          headers: { 'Content-Type': file.type.toLowerCase() },
          body: file,
        });
        if (!put.ok) throw new Error('The video upload did not finish. Please try again.');
      } finally {
        setUploadingBytes(false);
      }
      const uploaded = await completeUpload.mutateAsync({ uploadId: session.uploadId });
      const job = await create.mutateAsync({ data: { uploadId: uploaded.uploadId, language, personality: personality as 'professional' | 'epic' | 'hilarious' | 'savage', voiceId: selectedVoice, focusMode, ...(focusMode === 'player' ? { playerName: normalizedPlayerName, playerRole, ...(playerCue.trim() ? { playerCue: playerCue.trim() } : {}) } : {}), ...(focusNote.trim() ? { focusNote: focusNote.trim() } : {}), teamName: normalizedTeamName, rightsConfirmed: true } });
      await Promise.all([
        qc.invalidateQueries({ queryKey: getListCommentaryJobsQueryKey({ limit: 20 }) }),
        qc.invalidateQueries({ queryKey: getGetCommentarySummaryQueryKey() }),
      ]);
      setLocation(`/jobs/${encodeURIComponent(job.id)}`);
    } catch (err) { setError(friendlyError(err)); }
  };
  const jobs = jobsQuery.data?.jobs ?? [];
  const missing = checkingClip ? 'Checking clip length…' : !file ? 'Add your clip to continue' : !namesReady ? (focusMode === 'player' ? 'Add player and team names' : 'Add your team name') : !selectedVoice ? 'Choose a voice' : !rights ? 'Confirm permission to continue' : '';
  return <div className="shell min-h-[100dvh]">
    <Header />
    <main className="mx-auto max-w-[860px] px-4 pb-20 pt-8 sm:px-8 sm:pt-12">
      <div className="fade-up text-center sm:text-left">
        <p className="eyebrow">Star Player AI</p>
        <h1 className="display mt-2 text-[clamp(3rem,10vw,5.6rem)] font-extrabold leading-[.86]">Your clip.<br /><span className="text-[#d4f24a]">Big-match commentary.</span></h1>
        <p className="mx-auto mt-4 max-w-md text-[15px] leading-7 text-[#b4c2b8] sm:mx-0">Upload a moment from the weekend, tell us who to cheer for, and hear it called like a cup final.</p>
      </div>

      <section className="mt-9 space-y-4">
        <Step n={1} title="Upload your clip" done={!!file}>
          <button type="button" data-testid="button-choose-video" onClick={() => fileRef.current?.click()} onDragOver={e => { e.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={e => { e.preventDefault(); setDrag(false); chooseFile(e.dataTransfer.files[0]); }} className={`dropzone ${drag ? 'drag' : ''} ${file ? 'has-file' : ''} flex min-h-[150px] w-full flex-col items-center justify-center rounded-2xl px-5 py-6 text-center`}>
            {checkingClip ? <><span className="grid h-12 w-12 place-items-center rounded-full border border-[#d4f24a]/40 text-[#d4f24a]"><LoaderCircle size={22} className="animate-spin" /></span><span className="mt-3 text-base font-bold">Checking clip length…</span><span className="mt-1 text-xs text-[#93a598]">We check it before uploading.</span></> : file ? <><span className="grid h-12 w-12 place-items-center rounded-full bg-[#d4f24a] text-[#0d1a12]"><FileVideo2 size={22} /></span><span className="mt-3 max-w-full truncate text-sm font-bold" data-testid="text-file-name">{file.name}</span><span className="mt-1 text-xs text-[#93a598]">{(file.size / 1024 / 1024).toFixed(1)} MB · Tap to change</span></> : <><span className="ball grid h-12 w-12 place-items-center rounded-full border border-[#d4f24a]/40 text-[#d4f24a]"><UploadCloud size={22} /></span><span className="mt-3 text-base font-bold">Tap to choose a video</span><span className="mt-1 text-xs text-[#93a598]" data-testid="text-upload-limits">iPhone or Android video · 10–30 seconds (max 30) · up to 100 MB</span></>}
          </button>
          <input ref={fileRef} className="hidden" type="file" accept=".mp4,.mov,.m4v,video/mp4,video/quicktime,video/x-m4v" data-testid="input-video" onChange={e => { void chooseFile(e.target.files?.[0]); e.currentTarget.value = ''; }} />
        </Step>

        <Step n={2} title="Who is the star?" done={namesReady}>
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Story focus">
            {focusModes.map(option => <button type="button" role="radio" aria-checked={focusMode === option.id} data-testid={`button-focus-${option.id}`} key={option.id} onClick={() => setFocusMode(option.id)} className={`choice min-h-[88px] rounded-xl p-3.5 text-left ${focusMode === option.id ? 'on' : ''}`}>
              <span className="flex items-center gap-2 font-bold">{option.id === 'team' ? <Users size={16} /> : <Star size={16} />}{option.label}</span><span className="mt-1.5 block text-xs leading-5 text-[#9fb0a4]">{option.description}</span>
            </button>)}
          </div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2">
            {focusMode === 'player' && <FieldLabel text="Player's name">
              <input id="input-player-name" data-testid="input-player-name" aria-required="true" required className="field h-12 w-full px-4 text-base" maxLength={80} placeholder="e.g. Maya" value={playerName} onChange={e => setPlayerName(e.target.value)} />
            </FieldLabel>}
            <FieldLabel text="Team or club" className={focusMode === 'team' ? 'sm:col-span-2' : ''}>
              <input id="input-team-name" data-testid="input-team-name" aria-required="true" required className="field h-12 w-full px-4 text-base" maxLength={80} placeholder="e.g. Hollins Park U11" value={teamName} onChange={e => setTeamName(e.target.value)} />
            </FieldLabel>
          </div>
          <button type="button" data-testid="button-toggle-extras" aria-expanded={extrasOpen} onClick={() => setExtrasOpen(v => !v)} className="mt-4 flex w-full items-center justify-between rounded-xl px-1 py-2 text-left text-sm font-semibold text-[#cfe0d3] hover:text-[#d4f24a]">
            <span>{focusMode === 'player' ? 'Help us identify your player' : 'Anything we should highlight?'} <span className="font-normal text-[#83968a]">· optional</span></span>
            <ChevronDown size={17} className={`transition-transform ${extrasOpen ? 'rotate-180' : ''}`} />
          </button>
          {extrasOpen && <div className="reveal mt-2 grid gap-3 sm:grid-cols-2">
            {focusMode === 'player' && <>
              <FieldLabel text="Position">
                <div className="relative"><select data-testid="select-player-role" className="field h-12 w-full appearance-none px-4 pr-10 text-base" value={playerRole} onChange={e => setPlayerRole(e.target.value as PlayerRole)}>{playerRoles.map(role => <option key={role.id} value={role.id}>{role.label}</option>)}</select><ChevronDown size={15} className="pointer-events-none absolute right-4 top-4 text-[#83968a]" /></div>
              </FieldLabel>
              <FieldLabel text="How to spot them">
                <input data-testid="input-player-cue" className="field h-12 w-full px-4 text-base" maxLength={100} placeholder="e.g. number 7, yellow boots" value={playerCue} onChange={e => setPlayerCue(e.target.value)} />
              </FieldLabel>
              <p className="text-xs leading-5 text-[#8fa294] sm:col-span-2">We can't recognise someone from their name alone. A shirt number, kit colour or position helps us pick out the right player in the footage.</p>
            </>}
            <FieldLabel text="Anything we should highlight?" className="sm:col-span-2">
              <input data-testid="input-focus-note" className="field h-12 w-full px-4 text-base" maxLength={240} placeholder={focusMode === 'team' ? 'e.g. the passing move before the goal' : 'e.g. the tackle and the through ball'} value={focusNote} onChange={e => setFocusNote(e.target.value)} />
            </FieldLabel>
          </div>}
          <p className="mt-3 text-xs leading-5 text-[#83968a]">{focusMode === 'team' ? 'The commentary follows the whole team. Nobody is singled out as the star.' : "Your player is the hero, even if someone else scores. Keepers and defenders count too."}</p>
        </Step>

        <Step n={3} title="Pick a voice and style" done={!!selectedVoice}>
          <LanguageSelect value={language} onChange={next => { setLanguage(next); setVoiceId(voicesQuery.data?.voices.find(voice => voice.voiceId === selectedVoice)?.languages.includes(next) ? selectedVoice : ''); }} />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {personalities.map(item => <button type="button" data-testid={`button-personality-${item.id}`} key={item.id} aria-pressed={personality === item.id} onClick={() => setPersonality(item.id)} className={`choice min-h-[78px] rounded-xl p-3 text-left ${personality === item.id ? 'on' : ''}`}>
              <span className="display block text-xl font-bold">{item.label}</span><span className="mt-0.5 block text-[11px] leading-4 text-[#9fb0a4]">{item.desc}</span>
            </button>)}
          </div>
          <div className="mt-4">
            <p className="mb-2 text-sm font-semibold text-[#cfe0d3]">Commentator voice</p>
            {voicesQuery.isLoading ? <div className="h-[72px] animate-pulse rounded-xl bg-[#18291f]" /> : voicesQuery.isError ? <div className="space-y-2"><InlineError message={`Voices could not load: ${friendlyError(voicesQuery.error)}`} /><button onClick={() => voicesQuery.refetch()} data-testid="button-retry-voices" className="btn-secondary h-10 rounded-lg px-4 text-xs font-bold">Try again</button></div> : voices.length === 0 ? <div className="rounded-xl border border-dashed border-[#2f4a39] p-4 text-sm text-[#9fb0a4]">No voices are available right now. Please check back shortly.</div> : <div className="voice-card flex flex-col gap-3 rounded-2xl p-3 sm:flex-row sm:items-center">
              <VoicePreview url={selectedVoiceObj?.previewUrls[language] ?? null} name={selectedVoiceObj?.name ?? ''} />
              <div className="relative min-w-0 flex-1"><select data-testid="select-voice" value={selectedVoice} onChange={e => setVoiceId(e.target.value)} className="field h-12 w-full appearance-none px-4 pr-10 text-base" aria-label="Commentator voice"><option value="" disabled>Select a voice</option>{voices.map(v => <option value={v.voiceId} key={v.voiceId}>{v.name}</option>)}</select><ChevronDown size={15} className="pointer-events-none absolute right-4 top-4 text-[#83968a]" /></div>
            </div>}
          </div>
        </Step>

        <div className="panel space-y-4 p-4 sm:p-6">
          <label className="flex cursor-pointer items-start gap-3">
            <input data-testid="checkbox-rights" type="checkbox" checked={rights} onChange={e => setRights(e.target.checked)} className="mt-1 h-5 w-5 shrink-0 accent-[#d4f24a]" />
            <span><span className="block text-sm font-bold">I’m 18+ and have permission to upload this clip</span><span className="mt-1 block text-xs leading-5 text-[#9fb0a4]">I’m the adult using this account; children may appear in the clip but may not use the account. I filmed it or have permission from whoever did, and anyone identifiable (or their parent or guardian) is happy for it to be used. I won’t imitate a real person’s voice without permission.</span></span>
          </label>
          <details className="disclosure rounded-xl px-4 py-3 text-xs leading-5 text-[#9fb0a4]" data-testid="details-data-handling">
            <summary className="cursor-pointer select-none font-semibold text-[#cfe0d3]">How your clip is handled</summary>
            <ul className="mt-2 list-disc space-y-1 pl-4">
              <li>Your clip is sent to third-party AI services to analyse the play, write the commentary and create the voice.</li>
              <li>The final video is made by a rendering service that keeps a temporary public link for up to 24 hours. We download the result straight away and never show you that link.</li>
              <li>Your original and finished clips are stored privately and are available only to your signed-in account. They expire 7 days after the original upload; a new variation does not extend that period. Expired files are removed during automatic cleanup. Save anything you want to keep.</li>
              <li>You can delete a clip at any time. Copies held by the outside services follow their own retention rules.</li>
            </ul>
          </details>
          {error && <InlineError message={error} />}
          <button data-testid="button-start-processing" onClick={startJob} disabled={pending || checkingClip || !file || !namesReady || !selectedVoice || !rights || voicesQuery.isError} className="btn-primary flex h-14 w-full items-center justify-center gap-2 rounded-xl px-5 text-base">
            {pending ? <><LoaderCircle size={18} className="animate-spin" />{uploading ? 'Uploading your clip…' : 'Getting started…'}</> : <><Mic size={18} /> Create my commentary</>}
          </button>
          {missing && !pending && <p className="text-center text-xs text-[#83968a]" data-testid="text-missing-step">{missing}</p>}
        </div>
      </section>

      <section className="mt-14" aria-labelledby="previous-heading">
        <div className="mb-4 flex items-end justify-between">
          <h2 id="previous-heading" className="display text-3xl font-bold">Your previous clips</h2>
          {jobs.length > 0 && <span className="text-xs text-[#83968a]">{jobs.length} {jobs.length === 1 ? 'clip' : 'clips'}</span>}
        </div>
        <div className="panel overflow-hidden">
          {jobsQuery.isLoading ? <LoadingRows /> : jobsQuery.isError ? <div className="p-5"><InlineError message={`Couldn't load your clips: ${friendlyError(jobsQuery.error)}`} /><button data-testid="button-retry-jobs" onClick={() => jobsQuery.refetch()} className="btn-secondary mt-3 h-10 rounded-lg px-4 text-xs font-bold">Try again</button></div> : jobs.length === 0 ? <div className="px-6 py-12 text-center"><div className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-[#1b2d22] text-[#d4f24a]"><Clapperboard size={20} /></div><p className="mt-4 font-bold">Nothing here yet</p><p className="mt-1 text-sm text-[#8fa294]">Your finished commentaries will appear here.</p></div> : <div className="divide-y divide-[#22362b]">
            {jobs.map(job => <Link href={`/jobs/${encodeURIComponent(job.id)}`} key={job.id} data-testid={`link-job-${job.id}`} className="job-row flex min-h-[76px] items-center gap-3 px-4 py-3 sm:px-5">
              <div className={`grid h-11 w-11 shrink-0 place-items-center rounded-xl ${job.status === 'completed' ? 'bg-[#d4f24a]/12 text-[#d4f24a]' : job.status === 'failed' ? 'bg-[#f47568]/10 text-[#f47568]' : 'bg-[#1b2d22] text-[#b4c2b8]'}`}>{job.status === 'completed' ? <Play size={16} fill="currentColor" /> : job.status === 'failed' ? <Activity size={17} /> : <LoaderCircle size={17} className="animate-spin" />}</div>
              <div className="min-w-0 flex-1"><p className="truncate text-sm font-bold">{job.displayName}</p><p className="truncate text-xs text-[#8fa294]">{job.focusMode === 'player' && job.playerName ? job.playerName : job.teamName || job.fileName}</p><p className="mt-0.5 truncate text-xs text-[#8fa294]">{languageLabel(job.language)} · {personalityLabel(job.personality)} · {job.voiceName}{job.status !== 'completed' && job.status !== 'failed' ? ` · ${job.progress}%` : ''}</p></div>
              <StatusTag status={job.status} />
              <ArrowUpRight size={15} className="shrink-0 text-[#6f8576]" />
            </Link>)}
          </div>}
        </div>
      </section>
    </main>
  </div>;
}

function Step({ n, title, done, children }: { n: number; title: string; done: boolean; children: ReactNode }) {
  return <div className="panel step p-4 sm:p-6" style={{ animationDelay: `${n * 70}ms` }}>
    <div className="mb-4 flex items-center gap-3">
      <span className={`step-num grid h-8 w-8 shrink-0 place-items-center rounded-full text-sm font-extrabold ${done ? 'done' : ''}`}>{done ? <Check size={15} strokeWidth={3} /> : n}</span>
      <h2 className="text-lg font-bold">{title}</h2>
    </div>
    {children}
  </div>;
}
function FieldLabel({ text, className = '', children }: { text: string; className?: string; children: ReactNode }) {
  return <label className={`block text-sm font-semibold text-[#cfe0d3] ${className}`}><span className="mb-1.5 block">{text}</span>{children}</label>;
}
function VoicePreview({ url, name }: { url: string | null; name: string }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [previewError, setPreviewError] = useState('');
  useEffect(() => { setPlaying(false); setPreviewError(''); }, [url]);
  if (!url) return <div className="flex h-12 items-center gap-2 px-2 text-xs text-[#83968a]"><Headphones size={16} /> No preview for this voice</div>;
  const toggle = async () => { const a = audioRef.current; if (!a) return; setPreviewError(''); if (a.paused) { try { await a.play(); } catch { setPlaying(false); setPreviewError('Preview unavailable. Try another voice or try again.'); } } else { a.pause(); } };
  return <div><div className="flex items-center gap-3">
    <audio key={url} ref={audioRef} src={url.startsWith('voice-previews/') ? `${import.meta.env.BASE_URL}${url}` : url} preload="none" onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)} onError={() => { setPlaying(false); setPreviewError('Preview unavailable. Try another voice or try again.'); }} />
    <button type="button" data-testid="button-preview-voice" onClick={toggle} aria-label={playing ? `Pause ${name} preview` : `Play ${name} preview`} className={`preview-btn grid h-12 w-12 shrink-0 place-items-center rounded-full ${playing ? 'playing' : ''}`}>{playing ? <Pause size={18} fill="currentColor" /> : <Play size={18} fill="currentColor" className="ml-0.5" />}</button>
    <div className="sm:hidden"><p className="text-sm font-bold">{playing ? 'Playing…' : 'Hear this voice'}</p><p className="text-xs text-[#83968a]">{name}</p></div>
    <span className={`eq hidden sm:flex ${playing ? 'on' : ''}`} aria-hidden><i /><i /><i /><i /></span>
  </div>{previewError && <p role="status" className="mt-2 max-w-56 text-xs text-[#ffb3a8]">{previewError}</p>}</div>;
}
function personalityLabel(id: string) { return personalities.find(p => p.id === id)?.label ?? id; }

function InlineError({ message }: { message: string }) { return <div role="alert" className="rounded-lg border border-[#733c38] bg-[#3a201f] px-3 py-2.5 text-xs leading-5 text-[#ffb3a8]">{message}</div>; }
function StatusTag({ status }: { status: string }) {
  const cls = status === 'completed' ? 'text-[#e2f58a] bg-[#d4f24a]/10' : status === 'failed' ? 'text-[#ff9c91] bg-[#f47568]/10' : 'text-[#b5bbc4] bg-[#22362b]';
  return <span className={`rounded px-2 py-1 text-[9px] font-bold uppercase tracking-[.09em] ${cls}`}>{status}</span>;
}

function supportsVideoFileShare() {
  if (typeof window === 'undefined' || !window.isSecureContext || typeof File === 'undefined') return false;
  if (typeof navigator.share !== 'function' || typeof navigator.canShare !== 'function') return false;
  try {
    return navigator.canShare({ files: [new File(['video'], 'clip.mp4', { type: 'video/mp4' })] });
  } catch {
    return false;
  }
}

function getVideoDownloadUrl(videoUrl: string) {
  const url = new URL(videoUrl, window.location.href);
  url.searchParams.set('download', '1');
  return `${url.pathname}${url.search}${url.hash}`;
}

function getCommentaryFileName(fileName: string) {
  const base = fileName
    .normalize('NFKD')
    .replace(/[^a-z0-9_-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return `${base || 'star-player'}-commentary.mp4`;
}

function getDownloadGuidance() {
  const userAgent = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1)) {
    return 'After downloading, open the video in Files, tap Share, then choose Save Video.';
  }
  if (/Android/i.test(userAgent)) {
    return 'After downloading, open the video and choose a save or gallery option if available.';
  }
  return 'This browser cannot share video files. Download the MP4 to save it on your device.';
}

function getPhoneSaveLabel() {
  const userAgent = navigator.userAgent;
  if (/iPhone|iPad|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1)) {
    return 'Save to Photos';
  }
  if (/Android/i.test(userAgent)) return 'Save to phone';
  return 'Share video';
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
  const rename = useRenameCommentaryJob();
  const [editingName, setEditingName] = useState(false);
  const [clipName, setClipName] = useState('');
  const [nameError, setNameError] = useState('');
  const [regenOpen, setRegenOpen] = useState(false);
  const [personality, setPersonality] = useState('professional');
  const [language, setLanguage] = useState<CommentaryLanguage>('en');
  const [voiceId, setVoiceId] = useState('');
  const [playerName, setPlayerName] = useState('');
  const [teamName, setTeamName] = useState('');
  const [focusMode, setFocusMode] = useState<FocusMode>('player');
  const [playerRole, setPlayerRole] = useState<PlayerRole>('unspecified');
  const [playerCue, setPlayerCue] = useState('');
  const [focusNote, setFocusNote] = useState('');
  const [error, setError] = useState('');
  const [fileShareSupported] = useState(supportsVideoFileShare);
  const [savingVideo, setSavingVideo] = useState(false);
  const [preparedVideo, setPreparedVideo] = useState<File | null>(null);
  const [needsShareTap, setNeedsShareTap] = useState(false);
  const [saveStatus, setSaveStatus] = useState('');
  const job = jobQuery.data;
  useEffect(() => {
    setPreparedVideo(null);
    setNeedsShareTap(false);
  }, [jobId, job?.displayName]);
  const voices = (voicesQuery.data?.voices ?? []).filter(voice => voice.languages.includes(language));
  const selectedVoice = voices.some(voice => voice.voiceId === voiceId) ? voiceId : voices[0]?.voiceId || '';
  const selectedVoiceObj = voices.find(voice => voice.voiceId === selectedVoice);
  const busy = del.isPending || retry.isPending || regenerate.isPending || rename.isPending;
  const saveToPhone = async () => {
    if (!job?.resultVideoUrl || !fileShareSupported || savingVideo) return;
    setSavingVideo(true);
    setSaveStatus(preparedVideo ? 'Opening your phone’s share options…' : 'Preparing your video…');
    try {
      let file = preparedVideo;
      if (!file) {
        const response = await fetch(job.resultVideoUrl, { credentials: 'same-origin' });
        if (!response.ok) throw new Error('VIDEO_DOWNLOAD_FAILED');
        const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
        if (!contentType?.startsWith('video/')) throw new Error('INVALID_VIDEO_RESPONSE');
        const video = await response.blob();
        if (!video.size) throw new Error('EMPTY_VIDEO');
        file = new File([video], getCommentaryFileName(job.displayName), {
          type: contentType === 'application/octet-stream' ? 'video/mp4' : contentType,
        });
        setPreparedVideo(file);
      }

      if (!navigator.canShare?.({ files: [file] })) {
        setNeedsShareTap(false);
        setSaveStatus('This browser cannot share video files. Use Download video below.');
        return;
      }

      await navigator.share({ files: [file], title: job.displayName });
      setNeedsShareTap(false);
      setSaveStatus('Share sheet closed. If you chose Save Video, it should be in Photos.');
    } catch (shareError) {
      const name = shareError && typeof shareError === 'object' && 'name' in shareError
        ? String((shareError as { name?: unknown }).name ?? '')
        : '';
      if (name === 'AbortError') {
        setNeedsShareTap(false);
        setSaveStatus('Share cancelled. Your video is ready if you want to try again.');
      } else if (name === 'NotAllowedError' || name === 'TypeError') {
        setNeedsShareTap(true);
        setSaveStatus('Your video is ready. Tap Continue to open your phone’s share options.');
      } else {
        setNeedsShareTap(false);
        setSaveStatus('Could not prepare the share. Use Download video below, or try again.');
      }
    } finally {
      setSavingVideo(false);
    }
  };
  const refreshLists = async () => Promise.all([
    qc.invalidateQueries({ queryKey: getListCommentaryJobsQueryKey({ limit: 20 }) }),
    qc.invalidateQueries({ queryKey: getGetCommentarySummaryQueryKey() }),
    qc.invalidateQueries({ queryKey: getGetCommentaryJobQueryKey(jobId) }),
  ]);
  const onRename = async () => {
    if (!clipName.trim() || rename.isPending) return;
    setNameError('');
    try {
      const updated = await rename.mutateAsync({ jobId, data: { displayName: clipName.trim() } });
      qc.setQueryData(getGetCommentaryJobQueryKey(jobId), updated);
      setEditingName(false);
      await refreshLists();
    } catch (e) { setNameError(friendlyError(e)); }
  };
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
    if (!selectedVoice) return;
    setError('');
    if (!teamName.trim() || (focusMode === 'player' && !playerName.trim())) {
      setError(focusMode === 'player' ? 'Add the player and team names so the commentary knows who to follow.' : 'Enter the team or club name.');
      return;
    }
    try { const next = await regenerate.mutateAsync({ jobId, data: { language, personality: personality as 'professional' | 'epic' | 'hilarious' | 'savage', voiceId: selectedVoice, focusMode, ...(focusMode === 'player' ? { playerName: playerName.trim(), playerRole, ...(playerCue.trim() ? { playerCue: playerCue.trim() } : {}) } : {}), ...(focusNote.trim() ? { focusNote: focusNote.trim() } : {}), teamName: teamName.trim() } }); await refreshLists(); setRegenOpen(false); setLocation(`/jobs/${encodeURIComponent(next.id)}`); } catch (e) { setError(friendlyError(e)); }
  };
  if (jobQuery.isLoading) return <div className="shell min-h-[100dvh]"><Header /><main className="mx-auto max-w-5xl p-5 pt-10"><div className="h-8 w-32 animate-pulse rounded bg-[#22362b]" /><div className="panel mt-7 h-72 animate-pulse" /><div className="panel mt-5 h-48 animate-pulse" /></main></div>;
  if (jobQuery.isError || !job) return <div className="shell min-h-[100dvh]"><Header /><main className="mx-auto max-w-5xl p-5 pt-10"><Link href="/" className="btn-secondary inline-flex h-10 items-center gap-2 rounded-lg px-4 text-xs font-bold"><ArrowLeft size={15} /> All clips</Link><div className="panel mt-7 p-6"><InlineError message={`Could not load this job: ${friendlyError(jobQuery.error)}`} /><button data-testid="button-retry-load" onClick={() => jobQuery.refetch()} className="btn-secondary mt-4 h-10 rounded-lg px-4 text-xs font-bold">Retry</button></div></main></div>;
  const created = new Date(job.createdAt);
  return <div className="shell min-h-[100dvh]">
    <Header />
    <main className="mx-auto max-w-[1280px] px-4 pb-16 pt-6 sm:px-8 sm:pt-9">
      <Link href="/" className="inline-flex min-h-10 items-center gap-2 text-xs font-bold text-[#a5b6aa] hover:text-[#d4f24a]" data-testid="link-back-jobs"><ArrowLeft size={15} /> Back to my clips</Link>
      <div className="mt-5 flex flex-col justify-between gap-5 border-b border-[#22362b] pb-6 sm:flex-row sm:items-end">
        <div className="min-w-0 flex-1"><p className="eyebrow">Your clip</p>
          {editingName ? <form className="mt-2 max-w-xl space-y-2" onSubmit={e => { e.preventDefault(); void onRename(); }}>
            <label htmlFor="clip-name" className="text-xs font-bold text-[#cfe0d3]">Clip name</label>
            <input id="clip-name" data-testid="input-clip-name" autoFocus required maxLength={80} value={clipName} disabled={rename.isPending} onChange={e => setClipName(e.target.value)} className="field h-12 w-full px-3 text-base" />
            <div className="flex gap-2"><button data-testid="button-save-clip-name" disabled={!clipName.trim() || rename.isPending} className="btn-primary min-h-11 rounded-lg px-4 text-xs font-bold">{rename.isPending ? 'Saving…' : 'Save name'}</button><button type="button" disabled={rename.isPending} onClick={() => { setEditingName(false); setNameError(''); }} className="btn-secondary min-h-11 rounded-lg px-4 text-xs font-bold">Cancel</button></div>
            {nameError && <InlineError message={nameError} />}
          </form> : <>
            <h1 className="display mt-1 break-words text-[clamp(2.1rem,6vw,4rem)] font-extrabold leading-[1]">{job.displayName}</h1>
            <button type="button" data-testid="button-rename-clip" disabled={busy} onClick={() => { setClipName(job.displayName); setNameError(''); setEditingName(true); }} className="mt-2 inline-flex min-h-11 items-center gap-2 text-xs font-bold text-[#d4f24a]"><Pencil size={14} /> Edit clip name</button>
          </>}
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2 text-[11px] text-[#93a598]"><span>{personalityLabel(job.personality)} style</span><span className="h-1 w-1 rounded-full bg-[#3d5546]" /><span>{job.voiceName}</span><span className="h-1 w-1 rounded-full bg-[#3d5546]" /><span>{Number.isNaN(created.getTime()) ? '—' : created.toLocaleString()}</span></div></div>
        <div className="flex flex-wrap gap-2">
          {job.status === 'failed' && <button data-testid="button-retry-job" disabled={busy} onClick={onRetry} className="btn-primary inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-xs font-extrabold"><RefreshCw size={15} /> {retry.isPending ? 'Retrying…' : 'Try again'}</button>}
          {job.status === 'completed' && <button data-testid="button-open-regenerate" onClick={() => { setLanguage(job.language); setVoiceId(job.voiceId); setPersonality(job.personality); setFocusMode(job.focusMode ?? (job.playerName ? 'player' : 'team')); setPlayerName(job.playerName ?? ''); setTeamName(job.teamName ?? ''); setPlayerRole((job.playerRole as PlayerRole | null) ?? 'unspecified'); setPlayerCue(job.playerCue ?? ''); setFocusNote(job.focusNote ?? ''); setRegenOpen(v => !v); }} className="btn-secondary inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-xs font-bold"><Sparkles size={15} /> New variation</button>}
          <button data-testid="button-delete-job" disabled={busy} onClick={onDelete} className="btn-secondary inline-flex min-h-11 items-center gap-2 rounded-lg px-4 text-xs font-bold text-[#ff9d91]"><Trash2 size={15} /> Delete</button>
        </div>
      </div>
      {error && <div className="mt-4"><InlineError message={error} /></div>}
      {regenOpen && <div className="panel mt-5 space-y-4 p-4">
        <LanguageSelect variation value={language} onChange={next => { setLanguage(next); setVoiceId(voicesQuery.data?.voices.find(voice => voice.voiceId === selectedVoice)?.languages.includes(next) ? selectedVoice : ''); }} />
        <div className="voice-card flex flex-col gap-3 rounded-2xl p-3 sm:flex-row sm:items-center">
          <VoicePreview url={selectedVoiceObj?.previewUrls[language] ?? null} name={selectedVoiceObj?.name ?? ''} />
          <label className="min-w-0 flex-1"><span className="sr-only">Commentator voice</span><select data-testid="select-regen-voice" className="field h-12 w-full px-3 text-base" value={selectedVoice} onChange={event => setVoiceId(event.target.value)}><option value="" disabled>Select a voice</option>{voices.map(voice => <option key={voice.voiceId} value={voice.voiceId}>{voice.name}</option>)}</select></label>
        </div>
        <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="Variation story focus">
          {focusModes.map(option => <button type="button" role="radio" aria-checked={focusMode === option.id} data-testid={`button-regen-focus-${option.id}`} key={option.id} onClick={() => setFocusMode(option.id)} className={`min-h-[68px] rounded-lg border p-3 text-left transition-colors ${focusMode === option.id ? 'border-[#d4f24a] bg-[#d4f24a]/[.07]' : 'border-[#2a4233] bg-[#0f1d15] hover:border-[#545b67]'}`}>
            <span className="display block text-base font-bold">{option.label}</span><span className="mt-1 block text-[10px] text-[#9fb0a4]">{option.description}</span>
          </button>)}
        </div>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {focusMode === 'player' && <>
            <label className="block text-[10px] uppercase tracking-wider text-[#a5b6aa]">Player's name
              <input data-testid="input-regen-player-name" aria-required="true" required className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={80} value={playerName} onChange={e => setPlayerName(e.target.value)} />
            </label>
            <label className="block text-[10px] uppercase tracking-wider text-[#a5b6aa]">Player role
              <select data-testid="select-regen-player-role" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" value={playerRole} onChange={e => setPlayerRole(e.target.value as PlayerRole)}>{playerRoles.map(role => <option key={role.id} value={role.id}>{role.label}</option>)}</select>
            </label>
            <label className="block text-[10px] uppercase tracking-wider text-[#a5b6aa]">How to spot them · Optional
              <input data-testid="input-regen-player-cue" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={100} placeholder="Number, kit colour, position" value={playerCue} onChange={e => setPlayerCue(e.target.value)} />
            </label>
          </>}
          <label className="block text-[10px] uppercase tracking-wider text-[#a5b6aa]">Team or club
            <input data-testid="input-regen-team-name" aria-required="true" required className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={80} value={teamName} onChange={e => setTeamName(e.target.value)} />
          </label>
          <label className="block text-[10px] uppercase tracking-wider text-[#a5b6aa] sm:col-span-2">Anything we should highlight?
            <input data-testid="input-regen-focus-note" className="field mt-2 h-11 w-full px-3 text-sm normal-case tracking-normal" maxLength={240} placeholder="Example: saves, tackles, through balls, or the whole build-up" value={focusNote} onChange={e => setFocusNote(e.target.value)} />
          </label>
          <div className="flex flex-col justify-end gap-2"><div><label className="eyebrow mb-2 block">Style</label><select data-testid="select-regen-personality" className="field h-11 w-full px-3 text-sm" value={personality} onChange={e => setPersonality(e.target.value)}>{personalities.map(p => <option key={p.id} value={p.id}>{p.label}</option>)}</select></div><button data-testid="button-regenerate-job" disabled={!selectedVoice || !teamName.trim() || (focusMode === 'player' && !playerName.trim()) || busy} onClick={onRegenerate} className="btn-primary mt-2 h-11 rounded-lg px-5 text-xs font-extrabold">{regenerate.isPending ? 'Creating…' : 'Create variation'}</button></div>
        </div>
        <p className="text-[10px] leading-4 text-[#83968a]">{focusMode === 'team' ? 'This variation tells the team story without assuming a single scorer is the star.' : 'This variation follows the selected player through any verified contribution, not only a goal.'}</p>
        {voicesQuery.isError && <InlineError message={`Voices unavailable: ${friendlyError(voicesQuery.error)}`} />}
      </div>}
      <div className="mx-auto mt-6 max-w-4xl space-y-5">
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-[#22362b] px-5 py-4"><div><p className="eyebrow">{job.status === 'completed' ? 'Your creation journey' : 'Making your video'}</p><h2 className="display text-2xl font-bold">{job.status === 'failed' ? 'Needs another try' : job.status === 'completed' ? 'Your clip is ready' : job.progress === 0 ? 'Ready to begin' : 'Bringing it to life'}</h2></div><StatusTag status={job.status} /></div>
          <div className="p-5">
            <div className="flex items-end justify-between"><span className="display text-5xl font-bold">{job.progress}<span className="text-2xl text-[#83968a]">%</span></span><span className="mono text-[10px] uppercase text-[#9fb0a4]">{job.stage}</span></div>
            <div className="meter mt-3 h-2 overflow-hidden rounded-full"><span className="block h-full rounded-full transition-all duration-500" style={{ width: `${Math.max(0, Math.min(job.progress, 100))}%` }} /></div>
            <CreationStages stage={job.stage} status={job.status} />
            {job.errorMessage && <div className="mt-4"><InlineError message={job.errorMessage} /></div>}
          </div>
        </section>
        <section className="panel overflow-hidden">
          <div className="flex items-center justify-between border-b border-[#22362b] px-5 py-4"><div><p className="eyebrow">{job.status === 'completed' ? 'Your finished commentary' : 'Your video'}</p><h2 className="display text-2xl font-bold">{job.status === 'completed' ? 'Ready to watch' : 'Preview'}</h2></div><Clapperboard size={17} className="text-[#d4f24a]" /></div>
          <div className="flex max-h-[80svh] min-h-[220px] justify-center overflow-hidden bg-[#050806]">
            {job.resultVideoUrl ? <video data-testid="video-result" src={job.resultVideoUrl} controls playsInline className="max-h-[80svh] max-w-full object-contain" /> : <div className="relative grid min-h-[220px] w-full place-items-center bg-[radial-gradient(ellipse_at_50%_90%,rgba(201,226,41,.13),transparent_60%),linear-gradient(140deg,#171b1d,#0d0f13_65%)]">
              <div className="absolute inset-0 opacity-25" style={{ backgroundImage: 'linear-gradient(transparent 49%,rgba(255,255,255,.12) 50%,transparent 51%),linear-gradient(90deg,transparent 49%,rgba(255,255,255,.12) 50%,transparent 51%)', backgroundSize: '44px 44px' }} />
              <div className="relative text-center"><div className="mx-auto grid h-12 w-12 place-items-center rounded-full border border-[#d4f24a]/40 bg-[#d4f24a]/10 text-[#d4f24a]">{job.status === 'failed' ? <RefreshCw size={19} /> : <LoaderCircle size={19} className="animate-spin" />}</div><p className="display mt-3 text-2xl font-bold">{job.status === 'failed' ? 'Something went wrong' : 'Being made'}</p><p className="mt-1 text-[10px] text-[#9096a0]">{job.progress}% · {job.stage}</p></div>
            </div>}
          </div>
          <div className="grid grid-cols-3 divide-x divide-[#22362b] border-t border-[#22362b]">
            <Meta label="Duration" value={formatDuration(job.durationSeconds)} /><Meta label="Resolution" value={job.width && job.height ? `${job.width}×${job.height}` : '—'} /><Meta label="Frame rate" value={job.frameRate ? `${job.frameRate} fps` : '—'} />
          </div>
          {job.status === 'completed' && job.resultVideoUrl && <div className="border-t border-[#22362b] p-4">
            {fileShareSupported && <>
              <button type="button" data-testid="button-save-to-phone" onClick={saveToPhone} disabled={savingVideo || editingName || rename.isPending} className="btn-primary flex min-h-12 w-full items-center justify-center gap-2 rounded-xl px-4 text-sm font-extrabold disabled:cursor-wait disabled:opacity-70">
                {savingVideo ? <LoaderCircle size={17} className="animate-spin" /> : <Share size={17} />}
                {savingVideo ? (preparedVideo ? 'Opening share options…' : 'Preparing video…') : needsShareTap ? 'Continue to save' : getPhoneSaveLabel()}
              </button>
              <p className="mt-2 text-center text-xs leading-5 text-[#93a598]">Choose Save Video on iPhone or a save/gallery option on Android.</p>
              {saveStatus && <p role="status" aria-live="polite" className="mt-2 text-center text-xs leading-5 text-[#cfe0d3]">{saveStatus}</p>}
            </>}
            {!fileShareSupported && <p className="mb-3 text-center text-xs leading-5 text-[#93a598]">{getDownloadGuidance()}</p>}
            <p className="mt-2 text-center text-xs text-[#93a598]">Saved as “{job.displayName}”. You can edit the name above.</p>
            <a href={getVideoDownloadUrl(job.resultVideoUrl)} onClick={e => { if (editingName || rename.isPending) e.preventDefault(); }} aria-disabled={editingName || rename.isPending} download className={`btn-secondary flex min-h-11 items-center justify-center gap-2 rounded-lg text-sm font-bold ${fileShareSupported ? 'mt-3' : ''}`}><ArrowDownToLine size={17} /> {fileShareSupported ? 'Download instead' : 'Download video'}</a>
          </div>}
        </section>
        {voicesQuery.isError && <InlineError message={`Voices unavailable: ${friendlyError(voicesQuery.error)}`} />}
      </div>
    </main>
  </div>;
}
function Meta({ label, value }: { label: string; value: string }) { return <div className="px-3 py-3 text-center"><p className="eyebrow text-[8px]">{label}</p><p className="mono mt-1 text-[11px]">{value}</p></div>; }
function Router() {
  const { isLoading, isAuthenticated } = useAuth();
  if (isLoading) return <main className="shell min-h-[100dvh] p-5"><div className="mx-auto max-w-6xl"><div className="h-[70px] animate-pulse border-b border-[#22362b]" /><div className="mt-10 h-24 w-2/3 animate-pulse rounded bg-[#16261c]" /><div className="mt-8 grid gap-4 sm:grid-cols-4"><div className="h-24 animate-pulse rounded-xl bg-[#132219]" /><div className="h-24 animate-pulse rounded-xl bg-[#132219]" /><div className="h-24 animate-pulse rounded-xl bg-[#132219]" /><div className="h-24 animate-pulse rounded-xl bg-[#132219]" /></div></div></main>;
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
