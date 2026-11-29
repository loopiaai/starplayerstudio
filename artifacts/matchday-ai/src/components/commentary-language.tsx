export const languages = [
  { value: 'en', label: 'English' },
  { value: 'es', label: 'Español · Spanish' },
  { value: 'pt-BR', label: 'Português · Brazilian' },
  { value: 'ar', label: 'العربية · Arabic' },
] as const;

export type CommentaryLanguage = typeof languages[number]['value'];
export function languageLabel(value: string) {
  return languages.find(language => language.value === value)?.label ?? value;
}

export function LanguageSelect({ value, onChange, variation = false }: {
  value: CommentaryLanguage;
  onChange: (language: CommentaryLanguage) => void;
  variation?: boolean;
}) {
  return <label className="mb-4 block">
    <span className="mb-2 block text-sm font-semibold text-[#cfe0d3]">Commentary language</span>
    <select data-testid={variation ? 'select-regen-language' : 'select-language'} value={value} onChange={e => onChange(e.target.value as CommentaryLanguage)} className="field h-12 w-full px-3 text-base">
      {languages.map(language => <option key={language.value} value={language.value}>{language.label}</option>)}
    </select>
    <span className="mt-2 block text-xs leading-5 text-[#83968a]">{value === 'en' ? 'British and international voices, speaking English.' : 'Native-language commentary. Choose English to hear this voice in English.'}</span>
  </label>;
}
