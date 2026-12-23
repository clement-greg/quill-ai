import { PremiumVoice } from '@app/core/read-aloud/premium-speech-client';

export interface PremiumFilter {
  search: string;
  /** ISO 639-1 code; '' is any language. */
  language: string;
  gender: string;
  age: string;
  /** 'high_quality' is ElevenLabs' studio-grade recordings; only the library has it. */
  category: string;
  useCase: string;
}

/** English until the reader asks for something else. */
export const DEFAULT_PREMIUM_FILTER: PremiumFilter = {
  search: '', language: 'en', gender: '', age: '', category: '', useCase: '',
};

export const PREMIUM_USE_CASES = [
  { value: 'narrative_story', label: 'Narration' },
  { value: 'conversational', label: 'Conversational' },
  { value: 'characters_animation', label: 'Characters' },
  { value: 'informative_educational', label: 'Educational' },
  { value: 'entertainment_tv', label: 'Entertainment' },
  { value: 'social_media', label: 'Social media' },
  { value: 'advertisement', label: 'Advertisement' },
];

export const PREMIUM_SORTS = [
  { value: 'trending', label: 'Trending' },
  { value: 'usage_character_count_1y', label: 'Most used' },
  { value: 'created_date', label: 'Newest' },
];

export const PREMIUM_LANGUAGES = [
  ['en', 'English'], ['ar', 'Arabic'], ['zh', 'Chinese'], ['cs', 'Czech'], ['da', 'Danish'], ['nl', 'Dutch'],
  ['fil', 'Filipino'], ['fi', 'Finnish'], ['fr', 'French'], ['de', 'German'], ['el', 'Greek'], ['hi', 'Hindi'],
  ['hu', 'Hungarian'], ['id', 'Indonesian'], ['it', 'Italian'], ['ja', 'Japanese'], ['ko', 'Korean'], ['ms', 'Malay'],
  ['no', 'Norwegian'], ['pl', 'Polish'], ['pt', 'Portuguese'], ['ro', 'Romanian'], ['ru', 'Russian'], ['es', 'Spanish'],
  ['sv', 'Swedish'], ['ta', 'Tamil'], ['tr', 'Turkish'], ['uk', 'Ukrainian'], ['vi', 'Vietnamese'],
].map(([value, label]) => ({ value: value!, label: label! }));

/** "middle_aged" → "Middle aged". */
function words(value: string): string {
  const text = value.replace(/_/g, ' ').trim();
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "Male · Middle aged · American", plus the language when it isn't English. */
export function premiumMeta(voice: PremiumVoice): string {
  const language = voice.lang && voice.lang !== 'en'
    ? PREMIUM_LANGUAGES.find(l => l.value === voice.lang)?.label ?? voice.lang : '';
  return [words(voice.gender), words(voice.age), words(voice.accent), language].filter(Boolean).join(' · ');
}

export function useCaseLabel(voice: PremiumVoice): string {
  return PREMIUM_USE_CASES.find(u => u.value === voice.useCase)?.label ?? words(voice.useCase);
}

/** The account's voices matching the filters, by name. (Studio quality only applies to the library.) */
export function filterPremium(voices: readonly PremiumVoice[], filter: PremiumFilter): PremiumVoice[] {
  const search = filter.search.toLowerCase().split(/\s+/).filter(Boolean);
  return voices
    .filter(v =>
      // A voice that doesn't say its language isn't ruled out: most speak many.
      (!filter.language || !v.lang || v.lang === filter.language) &&
      (!filter.gender || v.gender === filter.gender) &&
      (!filter.age || v.age === filter.age) &&
      (!filter.useCase || v.useCase === filter.useCase))
    .filter(v => {
      const text = [v.name, v.tagline, premiumMeta(v), useCaseLabel(v), v.description].join(' ').toLowerCase();
      return search.every(word => text.includes(word));
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}
