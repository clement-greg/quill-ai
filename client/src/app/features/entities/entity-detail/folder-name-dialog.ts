import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { MatButtonModule } from '@angular/material/button';
import { MAT_DIALOG_DATA, MatDialogModule, MatDialogRef } from '@angular/material/dialog';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';

export interface FolderNameDialogData {
  title: string;
  confirm: string;
  name?: string;
}

/** Asks for a photo folder's name; closes with the trimmed name, or nothing on cancel. */
@Component({
  selector: 'app-folder-name-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, MatButtonModule, MatDialogModule, MatFormFieldModule, MatInputModule],
  template: `
    <h2 mat-dialog-title>{{ data.title }}</h2>
    <!-- [formGroup] is what makes Angular own the submit; a bare <form> would post and reload the page. -->
    <form [formGroup]="form" (ngSubmit)="save()">
      <mat-dialog-content>
        <mat-form-field appearance="outline" class="folder-name-field">
          <mat-label>Folder name</mat-label>
          <input matInput [formControl]="name" maxlength="100" cdkFocusInitial autocomplete="off" />
        </mat-form-field>
      </mat-dialog-content>
      <mat-dialog-actions align="end">
        <button mat-button type="button" mat-dialog-close>Cancel</button>
        <button mat-flat-button type="submit" [disabled]="name.invalid">{{ data.confirm }}</button>
      </mat-dialog-actions>
    </form>
  `,
  styles: `.folder-name-field { width: 100%; min-width: 260px; margin-top: 8px; }`,
})
export class FolderNameDialogComponent {
  readonly data = inject<FolderNameDialogData>(MAT_DIALOG_DATA);
  private readonly ref = inject(MatDialogRef<FolderNameDialogComponent, string>);

  readonly name = new FormControl(this.data.name ?? '', {
    nonNullable: true,
    validators: [Validators.required, Validators.pattern(/\S/)],
  });

  readonly form = new FormGroup({ name: this.name });

  save(): void {
    const value = this.name.value.trim();
    if (value) this.ref.close(value);
  }
}
