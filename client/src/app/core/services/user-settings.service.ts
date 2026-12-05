import { Injectable, signal, computed, inject } from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { firstValueFrom } from 'rxjs';
import { getQuillDesktop } from '@app/core/desktop/quill-desktop';
import { AiModelKey, AiModelSettings, AiOperation, isAiModelSettings, modelKeyFor } from '@shared/models/ai-model.model';
import { DEFAULT_THOUGHT_PAGE_SIZE, THOUGHT_PAGE_SIZE_OPTIONS } from '@shared/models/thought.model';

const HIDE_DESKTOP_TOOLBAR_KEY = 'quill_hide_desktop_toolbar';

export const DEFAULT_GENDER_OPTIONS = [
  'Female', 'Male', 'Non-binary', 'Genderfluid', 'Agender', 'Other',
];

export const DEFAULT_RACE_OPTIONS = [
  'Asian', 'Black / African', 'East Asian', 'Hispanic / Latino',
  'Indigenous / Native', 'Middle Eastern', 'Mixed / Multiracial',
  'Pacific Islander', 'South Asian', 'White / European', 'Other',
];

export const DEFAULT_ORIENTATION_OPTIONS = [
  'Asexual', 'Bisexual', 'Gay', 'Heterosexual', 'Lesbian',
  'Pansexual', 'Queer', 'Other',
];

export interface GhostCompleteItem {
  id: string;
  label: string;
  prompt: string;
}

export interface UserSettingsData {
  displayName?: string;
  avatarUrl?: string;
  avatarVideoUrl?: string;
  darkMode?: boolean;
  colorTheme?: string;
  editorFontSize?: string;
  editorFontFamily?: string;
  ghostCompleteItems?: GhostCompleteItem[];
  grammarCheckEnabled?: boolean;
  entityDetectionEnabled?: boolean;
  autoSaveEnabled?: boolean;
  fullBookEditing?: boolean;
  dialogueMarkupEnabled?: boolean;
  aiModels?: AiModelSettings;
  genderOptions?: string[];
  raceOptions?: string[];
  orientationOptions?: string[];
  thoughtsPageSize?: number;
  dailyWordGoal?: number;
}

/** Largest daily word goal the server accepts. */
export const MAX_DAILY_WORD_GOAL = 100_000;

@Injectable({ providedIn: 'root' })
export class UserSettingsService {
  private http = inject(HttpClient);
  private document = inject(DOCUMENT);

  constructor() {
    this.document.addEventListener('visibilitychange', () => {
      if (this.document.visibilityState === 'hidden') {
        this._showHiddenPhotos.set(false);
      }
    });
  }
  private _ghostCompleteItems = signal<GhostCompleteItem[]>([]);
  private _colorTheme = signal<string>('default');
  private _editorFontSize = signal<string>('normal');
  private _editorFontFamily = signal<string>('serif');
  private _displayName = signal<string>('');
  private _avatarUrl = signal<string>('');
  private _avatarVideoUrl = signal<string>('');
  private _grammarCheckEnabled = signal<boolean>(true);
  private _entityDetectionEnabled = signal<boolean>(true);
  private _autoSaveEnabled = signal<boolean>(false);
  private _fullBookEditing = signal<boolean>(false);
  private _dialogueMarkupEnabled = signal<boolean>(true);
  private _aiModels = signal<AiModelSettings>({});
  private _genderOptions = signal<string[]>(DEFAULT_GENDER_OPTIONS);
  private _raceOptions = signal<string[]>(DEFAULT_RACE_OPTIONS);
  private _orientationOptions = signal<string[]>(DEFAULT_ORIENTATION_OPTIONS);
  private _thoughtsPageSize = signal<number>(DEFAULT_THOUGHT_PAGE_SIZE);
  private _dailyWordGoal = signal<number>(0);
  private _showHiddenPhotos = signal<boolean>(false);
  private _hideDesktopToolbar = signal<boolean>(localStorage.getItem(HIDE_DESKTOP_TOOLBAR_KEY) === 'true');
  private _settingsLoaded = signal(false);
  /** True when the active theme is a dark variant (for backward compat). */
  readonly darkMode = computed(() =>
    this._colorTheme() === 'dark' || this._colorTheme() === 'midnight' || this._colorTheme() === 'crimson'
  );
  readonly colorTheme = this._colorTheme.asReadonly();
  readonly editorFontSize = this._editorFontSize.asReadonly();
  readonly editorFontFamily = this._editorFontFamily.asReadonly();
  readonly displayName = this._displayName.asReadonly();
  readonly avatarUrl = this._avatarUrl.asReadonly();
  readonly avatarVideoUrl = this._avatarVideoUrl.asReadonly();
  readonly ghostCompleteItems = this._ghostCompleteItems.asReadonly();
  readonly grammarCheckEnabled = this._grammarCheckEnabled.asReadonly();
  readonly entityDetectionEnabled = this._entityDetectionEnabled.asReadonly();
  readonly autoSaveEnabled = this._autoSaveEnabled.asReadonly();
  /** Whether chapter links open the full-book (paginated, all chapters) editor. */
  readonly fullBookEditing = this._fullBookEditing.asReadonly();
  /** Whether the chapter editor colors each line of dialogue by who says it. */
  readonly dialogueMarkupEnabled = this._dialogueMarkupEnabled.asReadonly();
  /** Model picked per AI operation; operations not listed use their default. */
  readonly aiModels = this._aiModels.asReadonly();
  /** Model the chat starts on (Luna unless the author picked another). */
  readonly chatModel = computed(() => modelKeyFor(this._aiModels(), 'chat'));
  readonly genderOptions = this._genderOptions.asReadonly();
  readonly raceOptions = this._raceOptions.asReadonly();
  readonly orientationOptions = this._orientationOptions.asReadonly();
  readonly thoughtsPageSize = this._thoughtsPageSize.asReadonly();
  /** Net words a day the author aims to write; 0 means no goal set. */
  readonly dailyWordGoal = this._dailyWordGoal.asReadonly();
  readonly showHiddenPhotos = this._showHiddenPhotos.asReadonly();
  readonly settingsLoaded = this._settingsLoaded.asReadonly();
  /** True inside the Electron desktop app, whose native menus duplicate the top bar. */
  readonly isDesktopApp = !!getQuillDesktop();
  /** The user's choice, stored per device since it only applies to the desktop app. */
  readonly hideDesktopToolbar = this._hideDesktopToolbar.asReadonly();
  /** Whether the top bar is actually hidden — never in a browser, where it is the only navigation. */
  readonly toolbarHidden = computed(() => this.isDesktopApp && this._hideDesktopToolbar());

  /** Loads all settings from the server. Call after authentication. */
  async loadFromServer(): Promise<void> {
    try {
      const settings = await firstValueFrom(this.http.get<UserSettingsData>('/api/user-settings'));
      this._displayName.set(settings.displayName ?? '');
      this._avatarUrl.set(settings.avatarUrl ?? '');
      this._avatarVideoUrl.set(settings.avatarVideoUrl ?? '');
      // Migrate: if no colorTheme yet, fall back to the legacy darkMode flag
      this._colorTheme.set(settings.colorTheme ?? (settings.darkMode ? 'dark' : 'default'));
      this._editorFontSize.set(settings.editorFontSize ?? 'normal');
      this._editorFontFamily.set(settings.editorFontFamily ?? 'serif');
      this._ghostCompleteItems.set(settings.ghostCompleteItems ?? []);
      this._grammarCheckEnabled.set(settings.grammarCheckEnabled ?? true);
      this._entityDetectionEnabled.set(settings.entityDetectionEnabled ?? true);
      this._autoSaveEnabled.set(settings.autoSaveEnabled ?? false);
      this._fullBookEditing.set(settings.fullBookEditing ?? false);
      this._dialogueMarkupEnabled.set(settings.dialogueMarkupEnabled ?? true);
      this._aiModels.set(isAiModelSettings(settings.aiModels) ? settings.aiModels : {});
      this._genderOptions.set(settings.genderOptions ?? DEFAULT_GENDER_OPTIONS);
      this._raceOptions.set(settings.raceOptions ?? DEFAULT_RACE_OPTIONS);
      this._orientationOptions.set(settings.orientationOptions ?? DEFAULT_ORIENTATION_OPTIONS);
      this._thoughtsPageSize.set(
        (THOUGHT_PAGE_SIZE_OPTIONS as readonly number[]).includes(settings.thoughtsPageSize ?? NaN)
          ? settings.thoughtsPageSize!
          : DEFAULT_THOUGHT_PAGE_SIZE,
      );
      this._dailyWordGoal.set(isValidDailyWordGoal(settings.dailyWordGoal) ? settings.dailyWordGoal : 0);
    } catch {
      // Server unavailable — signals keep their default values
    }
    this._settingsLoaded.set(true);
  }

  private saveToServer(): void {
    firstValueFrom(
      this.http.put<UserSettingsData>('/api/user-settings', {
        displayName: this._displayName(),
        avatarUrl: this._avatarUrl(),
        avatarVideoUrl: this._avatarVideoUrl(),
        colorTheme: this._colorTheme(),
        darkMode: this.darkMode(),
        editorFontSize: this._editorFontSize(),
        editorFontFamily: this._editorFontFamily(),
        ghostCompleteItems: this._ghostCompleteItems(),
        grammarCheckEnabled: this._grammarCheckEnabled(),
        entityDetectionEnabled: this._entityDetectionEnabled(),
        autoSaveEnabled: this._autoSaveEnabled(),
        fullBookEditing: this._fullBookEditing(),
        dialogueMarkupEnabled: this._dialogueMarkupEnabled(),
        aiModels: this._aiModels(),
        genderOptions: this._genderOptions(),
        raceOptions: this._raceOptions(),
        orientationOptions: this._orientationOptions(),
        thoughtsPageSize: this._thoughtsPageSize(),
        dailyWordGoal: this._dailyWordGoal(),
      })
    ).catch(() => {});
  }

  /** Sets the daily word goal (0 clears it). Ignores values the server would reject. */
  setDailyWordGoal(value: number): void {
    if (!isValidDailyWordGoal(value) || value === this._dailyWordGoal()) return;
    this._dailyWordGoal.set(value);
    this.saveToServer();
  }

  private saveItems(items: GhostCompleteItem[]): void {
    this._ghostCompleteItems.set(items);
    this.saveToServer();
  }

  addItem(label: string, prompt: string): void {
    const item: GhostCompleteItem = { id: crypto.randomUUID(), label: label.trim(), prompt: prompt.trim() };
    this.saveItems([...this._ghostCompleteItems(), item]);
  }

  updateItem(id: string, label: string, prompt: string): void {
    this.saveItems(this._ghostCompleteItems().map(item =>
      item.id === id ? { ...item, label: label.trim(), prompt: prompt.trim() } : item
    ));
  }

  removeItem(id: string): void {
    this.saveItems(this._ghostCompleteItems().filter(item => item.id !== id));
  }

  reorderItems(items: GhostCompleteItem[]): void {
    this.saveItems(items);
  }

  setColorTheme(value: string): void {
    this._colorTheme.set(value);
    this.saveToServer();
  }

  setEditorFontSize(value: string): void {
    this._editorFontSize.set(value);
    this.saveToServer();
  }

  setEditorFontFamily(value: string): void {
    this._editorFontFamily.set(value);
    this.saveToServer();
  }

  /** @deprecated Use setColorTheme instead. Kept for backward compatibility. */
  setDarkMode(value: boolean): void {
    this._colorTheme.set(value ? 'dark' : 'default');
    this.saveToServer();
  }

  setDisplayName(value: string): void {
    this._displayName.set(value);
    this.saveToServer();
  }

  setAvatarUrl(value: string): void {
    this._avatarUrl.set(value);
    this.saveToServer();
  }

  setGrammarCheckEnabled(value: boolean): void {
    this._grammarCheckEnabled.set(value);
    this.saveToServer();
  }

  setEntityDetectionEnabled(value: boolean): void {
    this._entityDetectionEnabled.set(value);
    this.saveToServer();
  }

  setThoughtsPageSize(value: number): void {
    if (!(THOUGHT_PAGE_SIZE_OPTIONS as readonly number[]).includes(value) || value === this._thoughtsPageSize()) return;
    this._thoughtsPageSize.set(value);
    this.saveToServer();
  }

  setAutoSaveEnabled(value: boolean): void {
    this._autoSaveEnabled.set(value);
    this.saveToServer();
  }

  setFullBookEditing(value: boolean): void {
    this._fullBookEditing.set(value);
    this.saveToServer();
  }

  setDialogueMarkupEnabled(value: boolean): void {
    this._dialogueMarkupEnabled.set(value);
    this.saveToServer();
  }

  /** The model an operation runs on: the author's pick, or the operation's default. */
  modelFor(op: AiOperation): AiModelKey {
    return modelKeyFor(this._aiModels(), op);
  }

  setAiModel(op: AiOperation, model: AiModelKey): void {
    this._aiModels.update(current => ({ ...current, [op]: model }));
    this.saveToServer();
  }

  /** Puts every operation back on its default model. */
  resetAiModels(): void {
    this._aiModels.set({});
    this.saveToServer();
  }

  clearAvatarUrl(): void {
    this._avatarUrl.set('');
    this.saveToServer();
  }

  setAvatarVideoUrl(value: string): void {
    this._avatarVideoUrl.set(value);
    this.saveToServer();
  }

  clearAvatarVideoUrl(): void {
    this._avatarVideoUrl.set('');
    this.saveToServer();
  }

  /** Uploads a profile video to blob storage and returns its stored URL. */
  uploadProfileVideo(file: File): Promise<string> {
    const formData = new FormData();
    formData.append('file', file);
    return firstValueFrom(
      this.http.post<{ url: string; thumbnailUrl: string }>('/api/upload', formData)
    ).then(res => res.url);
  }

  setGenderOptions(values: string[]): void {
    this._genderOptions.set(values);
    this.saveToServer();
  }

  setRaceOptions(values: string[]): void {
    this._raceOptions.set(values);
    this.saveToServer();
  }

  setOrientationOptions(values: string[]): void {
    this._orientationOptions.set(values);
    this.saveToServer();
  }

  setHideDesktopToolbar(value: boolean): void {
    this._hideDesktopToolbar.set(value);
    localStorage.setItem(HIDE_DESKTOP_TOOLBAR_KEY, String(value));
  }

  setShowHiddenPhotos(value: boolean): void {
    this._showHiddenPhotos.set(value);
    this.saveToServer();
  }

  getMatchingItems(input: string): GhostCompleteItem[] {
    const lower = input.toLowerCase().trim();
    if (!lower) return this._ghostCompleteItems();
    return this._ghostCompleteItems().filter(item =>
      item.label.toLowerCase().includes(lower) || item.prompt.toLowerCase().includes(lower)
    );
  }
}

function isValidDailyWordGoal(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_DAILY_WORD_GOAL;
}
