import { ChangeDetectionStrategy, Component, computed, inject, input, output, signal } from '@angular/core';
import { MatButtonToggleModule } from '@angular/material/button-toggle';
import { isElevenVoice } from '@app/core/read-aloud/read-aloud.model';
import { ReadAloudService } from '@app/core/read-aloud/read-aloud.service';
import { PremiumVoicesComponent } from './premium-voices';
import { VoiceGalleryComponent } from './voice-gallery';

type Provider = 'microsoft' | 'premium';

/** The online voices, Microsoft's and the premium (ElevenLabs) ones, a tab each
 *  when both are on. Opens on the tab the current voice is in. */
@Component({
  selector: 'app-voice-browser',
  imports: [MatButtonToggleModule, PremiumVoicesComponent, VoiceGalleryComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  styles: `
    :host { display: block; }
    .vb-tabs { margin-bottom: 8px; }
    .vb-note { font-size: 13px; color: var(--mat-sys-on-surface-variant); max-width: 640px; margin: 0 0 14px; }
  `,
  template: `
    @if (both()) {
      <mat-button-toggle-group class="vb-tabs" [value]="provider()" (change)="chosen.set($event.value)"
        aria-label="Voice provider" hideSingleSelectionIndicator>
        <mat-button-toggle value="microsoft">Microsoft</mat-button-toggle>
        <mat-button-toggle value="premium">Premium · ElevenLabs</mat-button-toggle>
      </mat-button-toggle-group>
    }
    @if (provider() === 'premium') {
      <p class="vb-note">
        The most lifelike voices. They use ElevenLabs credits the first time a paragraph is read; after that it replays
        for free until its text changes. Samples are free.
      </p>
      <app-premium-voices [mode]="mode()" [selectedId]="selectedId()" (picked)="picked.emit($event)" />
    } @else {
      <p class="vb-note">Natural-sounding voices from Microsoft Azure. Press play to hear one, and pin favorites to keep them at the top.</p>
      <app-voice-gallery [mode]="mode()" [selectedId]="selectedId()" (picked)="picked.emit($event)" />
    }
  `,
})
export class VoiceBrowserComponent {
  private readonly ra = inject(ReadAloudService);
  readonly mode = input<'reader' | 'pick'>('reader');
  readonly selectedId = input<string | null>(null);
  readonly picked = output<{ id: string }>();

  readonly chosen = signal<Provider | null>(null);
  readonly both = computed(() => this.ra.premiumEnabled() && this.ra.azureCatalog().length > 0);
  readonly provider = computed<Provider>(() => {
    if (!this.both()) return this.ra.premiumEnabled() ? 'premium' : 'microsoft';
    const current = this.mode() === 'pick' ? this.selectedId() : this.ra.voiceId();
    return this.chosen() ?? (isElevenVoice(current) ? 'premium' : 'microsoft');
  });
}
