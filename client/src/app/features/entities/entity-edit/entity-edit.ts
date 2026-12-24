import { Component, input, output, signal, inject, effect, computed, HostListener } from '@angular/core';
import { Router } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatInputModule } from '@angular/material/input';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatSelectModule } from '@angular/material/select';
import { MatProgressSpinnerModule } from '@angular/material/progress-spinner';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatTabsModule } from '@angular/material/tabs';
import { MatDialog } from '@angular/material/dialog';
import { TextFieldModule } from '@angular/cdk/text-field';
import { Entity, EntityReference } from '@shared/models/entity.model';
import { renamedNameParts } from '@shared/models/entity-names';
import { EntityService } from '../entity.service';
import { ImageGenDialogComponent, ImageGenResult } from './image-gen-dialog';
import { PhotoPickerDialogComponent, PhotoPickerResult } from './photo-picker-dialog';
import { UserSettingsService } from '@app/core/services/user-settings.service';
import { EntityLocationPickerComponent } from './entity-location-picker';
import { EntityVoiceDialogComponent } from './entity-voice-dialog';
import { isElevenVoice } from '@app/core/read-aloud/read-aloud.model';
import { ReadAloudService } from '@app/core/read-aloud/read-aloud.service';
import { displayName } from '@app/shared/voice-gallery/voice-filter';
import { VOICE_RATES, voiceRateOf } from '@shared/models/dialogue.model';

/** Whether two drafts would save the same; a cleared field counts as an unset one. */
function sameFields(a: Entity | null, b: Entity | null): boolean {
  const text = (e: Entity | null, key: string) => {
    const value = e?.[key as keyof Entity];
    return value === '' ? undefined : JSON.stringify(value);
  };
  return Object.keys({ ...a, ...b }).every(key => text(a, key) === text(b, key));
}

@Component({
  selector: 'app-entity-edit',
  imports: [
    FormsModule,
    MatButtonModule,
    MatIconModule,
    MatInputModule,
    MatFormFieldModule,
    MatSelectModule,
    MatProgressSpinnerModule,
    MatTooltipModule,
    MatTabsModule,
    TextFieldModule,
    EntityLocationPickerComponent,
  ],
  templateUrl: './entity-edit.html',
  styleUrl: './entity-edit.scss',
})
export class EntityEditComponent {
  private entityService = inject(EntityService);
  private dialog = inject(MatDialog);
  private router = inject(Router);
  private settingsService = inject(UserSettingsService);
  private readAloud = inject(ReadAloudService);

  readonly genderOptions = this.settingsService.genderOptions;
  readonly raceOptions = this.settingsService.raceOptions;
  readonly orientationOptions = this.settingsService.orientationOptions;

  entity = input.required<Entity>();
  isNew = input(false);
  save = output<Entity>();
  cancel = output<void>();
  archive = output<string>();
  unarchive = output<string>();
  refresh = output<void>();
  viewDetails = output<void>();
  /** Emits the stored entity after a photo change on an existing entity is saved. */
  photoSaved = output<Entity>();

  readonly entityTypes: Entity['type'][] = ['PERSON', 'PLACE', 'THING'];
  readonly referenceOptions: { value: EntityReference; label: string; requiresTitle?: boolean }[] = [
    { value: 'full-name', label: 'Full Name' },
    { value: 'first-name', label: 'First Name' },
    { value: 'last-name', label: 'Last Name' },
    { value: 'nickname', label: 'Nickname' },
    { value: 'title-full-name', label: 'Title + Full Name (e.g. Dr Sanderson Williams)', requiresTitle: true },
    { value: 'title-last-name', label: 'Title + Last Name (e.g. Dr Williams)', requiresTitle: true },
  ];

  referenceOptionsForCurrentType = computed(() => {
    const type = this.draft()?.type;
    if (type !== 'PERSON') {
      return this.referenceOptions.filter(o => o.value === 'full-name' || o.value === 'nickname');
    }
    return this.referenceOptions;
  });

  draft = signal<Entity | null>(null);
  /** The draft as it stood when last loaded or saved. */
  private readonly baseline = signal<Entity | null>(null);
  /** True while the draft has edits that haven't been saved. */
  readonly dirty = computed(() => !sameFields(this.draft(), this.baseline()));
  /** The full name the draft's first and last name were last matched to. */
  private splitName = '';
  aliasInput = signal('');
  thumbnailPreview = signal<string | null>(null);
  uploading = signal(false);
  generatingImage = signal(false);
  generatingPersonality = signal(false);
  generatingBiography = signal(false);
  refreshing = signal(false);

  isNarrator = computed(() => !!this.entity().isNarrator);
  /** Only saved places have a second tab; otherwise the tab bar is hidden. */
  hasLocationTab = computed(() => this.draft()?.type === 'PLACE' && !this.isNew());

  /** Character voices are online voices, offered when the server has them. */
  readonly voicesAvailable = computed(() => this.readAloud.azureCatalog().length > 0 || this.readAloud.premiumEnabled());
  readonly voiceName = computed(() => {
    const id = this.draft()?.voiceId;
    if (!id) return this.isNarrator() ? "The reader's own voice" : 'Narration voice';
    const premium = this.readAloud.premiumVoices().find(v => v.id === id);
    if (premium) return `${premium.name} · Premium`;
    if (isElevenVoice(id)) return 'Premium voice';
    const voice = this.readAloud.azureCatalog().find(v => v.id === id);
    return voice ? `${displayName(voice)} · ${voice.localeName}` : id.replace(/^azure:/, '');
  });


  constructor() {
    void this.readAloud.loadVoices();
    effect(() => {
      const e = this.entity();
      const draft = { ...e };
      if (e.type === 'PERSON' && !e.preferredReference) {
        draft.preferredReference = 'first-name';
      } else if (e.type !== 'PERSON' && !e.preferredReference) {
        draft.preferredReference = 'full-name';
      }
      this.splitName = e.name;
      this.draft.set(draft);
      this.baseline.set(draft);
      this.thumbnailPreview.set(this.proxyUrl(e.thumbnailUrl));
    });
  }

  readonly voiceRates = VOICE_RATES;

  /** Normal speed is stored as no speed at all. */
  setVoiceRate(value: number): void {
    this.update('voiceRate', voiceRateOf(value));
  }

  chooseVoice(): void {
    const d = this.draft();
    if (!d) return;
    EntityVoiceDialogComponent.open(this.dialog, {
      name: d.name || 'this character',
      voiceId: d.voiceId ?? null,
      isNarrator: this.isNarrator(),
    }).subscribe(result => {
      if (result) this.update('voiceId', result.voiceId ?? undefined);
    });
  }

  addAlias(): void {
    const value = this.aliasInput().trim();
    if (!value) return;
    const current = this.draft();
    if (!current) return;
    const aliases = current.aliases ?? [];
    if (aliases.some(a => a.toLowerCase() === value.toLowerCase())) {
      this.aliasInput.set('');
      return;
    }
    this.draft.set({ ...current, aliases: [...aliases, value] });
    this.aliasInput.set('');
  }

  removeAlias(index: number): void {
    const current = this.draft();
    if (!current) return;
    const aliases = [...(current.aliases ?? [])];
    aliases.splice(index, 1);
    this.draft.set({ ...current, aliases });
  }

  update<K extends keyof Entity>(field: K, value: Entity[K]): void {
    const current = this.draft();
    if (current) {
      const updated = { ...current, [field]: value };
      if (field === 'type') {
        const personOnlyRefs: EntityReference[] = ['first-name', 'last-name', 'title-full-name', 'title-last-name'];
        if (value === 'PERSON' && !current.preferredReference) {
          updated.preferredReference = 'first-name';
        } else if (value !== 'PERSON' && personOnlyRefs.includes(current.preferredReference as EntityReference)) {
          updated.preferredReference = 'full-name';
        }
      }
      this.draft.set(updated);
    }
  }

  proxyUrl(url: string | undefined): string | null {
    if (!url) return null;
    const filename = url.split('/').pop();
    return filename ? `/api/image/${filename}` : null;
  }

  @HostListener('paste', ['$event'])
  onPaste(event: ClipboardEvent): void {
    const target = event.target as HTMLElement;
    if (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA') return;
    if (this.isNarrator()) return;

    const items = event.clipboardData?.items;
    if (!items) return;

    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith('image/')) {
        const file = items[i].getAsFile();
        if (!file) continue;
        event.preventDefault();
        this.uploadFile(file);
        break;
      }
    }
  }

  onFileSelected(event: Event): void {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;

    this.uploadFile(file);
  }

  private uploadFile(file: File): void {
    const reader = new FileReader();
    reader.onload = () => this.thumbnailPreview.set(reader.result as string);
    reader.readAsDataURL(file);

    this.uploading.set(true);
    this.entityService.uploadThumbnail(file).subscribe({
      next: ({ url, thumbnailUrl }) => {
        this.setProfilePhoto(url, thumbnailUrl);
        this.uploading.set(false);
      },
      error: () => this.uploading.set(false),
    });
  }

  /** Keeps First and Last Name in step with an edited Name. */
  onNameBlur(): void {
    const d = this.draft();
    if (!d || d.type !== 'PERSON' || d.isNarrator || !d.name.trim()) return;
    const parts = renamedNameParts(this.splitName, d);
    this.splitName = d.name;
    if (parts.firstName !== (d.firstName ?? '') || parts.lastName !== (d.lastName ?? '')) {
      this.draft.set({ ...d, ...parts });
    }
  }

  /**
   * Sets the profile picture without touching the rest of the draft. On an
   * existing entity the photo is saved straight away (and only the photo), so
   * a freshly generated image is not lost if the author never hits Save.
   */
  setProfilePhoto(url: string, thumbnailUrl: string): void {
    const current = this.draft();
    if (current) this.draft.set({ ...current, thumbnailUrl, originalUrl: url });
    this.thumbnailPreview.set(this.proxyUrl(thumbnailUrl));

    const id = this.entity().id;
    if (this.isNew() || !id) return;
    this.entityService.setProfilePhoto(id, url, thumbnailUrl).subscribe({
      next: saved => {
        this.baseline.update(b => (b ? { ...b, thumbnailUrl, originalUrl: url } : b));
        this.photoSaved.emit(saved);
      },
      // The photo stays in the draft, so Save still applies it.
      error: () => undefined,
    });
  }

  openPhotoPickerDialog(): void {
    // Always fetch fresh photos from the server so deletions made in the
    // detail view are reflected without needing a full app reload.
    this.entityService.getById(this.entity().id).subscribe({
      next: (fresh) => {
        const dialogRef = this.dialog.open(PhotoPickerDialogComponent, {
          data: fresh.photos ?? [],
          panelClass: 'photo-picker-panel',
          autoFocus: false,
        });
        dialogRef.afterClosed().subscribe((result: PhotoPickerResult | undefined) => {
          if (result) this.setProfilePhoto(result.url, result.thumbnailUrl);
        });
      },
    });
  }

  openGenerateImageDialog(): void {
    const dialogRef = this.dialog.open(ImageGenDialogComponent, { width: '500px' });
    dialogRef.afterClosed().subscribe((result: ImageGenResult | undefined) => {
      if (!result) return;
      this.generatingImage.set(true);
      this.entityService.generateImage(result.prompt).subscribe({
        next: ({ url, thumbnailUrl }) => {
          this.setProfilePhoto(url, thumbnailUrl);
          this.generatingImage.set(false);
        },
        error: () => this.generatingImage.set(false),
      });
    });
  }

  onSave(): void {
    this.onNameBlur(); // Saving straight from the Name field may not blur it first.
    const d = this.draft();
    if (!d || !d.name.trim()) return;
    this.save.emit(d);
  }

  generateBiography(): void {
    const d = this.draft();
    if (!d) return;
    this.generatingBiography.set(true);
    this.entityService.generateBiography(d.id).subscribe({
      next: ({ biography }) => {
        this.draft.set({ ...d, biography });
        this.generatingBiography.set(false);
      },
      error: () => this.generatingBiography.set(false),
    });
  }

  generatePersonality(): void {
    const d = this.draft();
    if (!d) return;
    this.generatingPersonality.set(true);
    this.entityService.generatePersonality(d.id, d.personality ?? '').subscribe({
      next: ({ personality }) => {
        this.draft.set({ ...d, personality });
        this.generatingPersonality.set(false);
      },
      error: () => this.generatingPersonality.set(false),
    });
  }

  onCancel(): void {
    this.cancel.emit();
  }

  onRefresh(): void {
    this.refresh.emit();
  }

  onViewDetails(): void {
    this.viewDetails.emit();
  }

  onArchive(): void {
    const d = this.draft();
    if (d?.id) {
      this.archive.emit(d.id);
    }
  }

  onUnarchive(): void {
    const d = this.draft();
    if (d?.id) {
      this.unarchive.emit(d.id);
    }
  }

  openRelationshipDiagram(): void {
    const d = this.draft();
    if (d?.seriesId) {
      this.router.navigate(['/series', d.seriesId, 'relationships']);
    }
  }

}
