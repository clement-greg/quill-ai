import { TestBed } from '@angular/core/testing';
import { MAT_DIALOG_DATA, MatDialogRef } from '@angular/material/dialog';
import { FolderNameDialogComponent } from './folder-name-dialog';

describe('FolderNameDialogComponent', () => {
  function create(name?: string) {
    const close = vi.fn();
    TestBed.configureTestingModule({
      providers: [
        { provide: MAT_DIALOG_DATA, useValue: { title: 'New folder', confirm: 'Create', name } },
        { provide: MatDialogRef, useValue: { close } },
      ],
    });
    const fixture = TestBed.createComponent(FolderNameDialogComponent);
    fixture.detectChanges();
    return { cmp: fixture.componentInstance, close, fixture };
  }

  it('closes with the trimmed name', () => {
    const { cmp, close } = create();
    cmp.name.setValue('  Trips  ');
    cmp.save();
    expect(close).toHaveBeenCalledWith('Trips');
  });

  it('prefills the current name and refuses a blank one', () => {
    const { cmp, close } = create('Old');
    expect(cmp.name.value).toBe('Old');
    cmp.name.setValue('   ');
    expect(cmp.name.invalid).toBe(true);
    cmp.save();
    expect(close).not.toHaveBeenCalled();
  });

  it('submitting the form saves without letting the browser post and reload', () => {
    const { cmp, close, fixture } = create();
    cmp.name.setValue('Originals');
    const form = (fixture.nativeElement as HTMLElement).querySelector('form')!;
    const submit = new Event('submit', { cancelable: true });
    form.dispatchEvent(submit);
    expect(submit.defaultPrevented).toBe(true);
    expect(close).toHaveBeenCalledWith('Originals');
  });
});
