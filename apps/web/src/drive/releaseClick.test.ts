import { fireEvent } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ignoreReleaseClick, RELEASE_CLICK_MS } from './releaseClick';

describe('ignoreReleaseClick', () => {
  const onClick = vi.fn();
  const onDone = vi.fn();
  let button: HTMLButtonElement;
  beforeEach(() => {
    vi.useFakeTimers();
    onClick.mockClear();
    onDone.mockClear();
    button = document.createElement('button');
    button.addEventListener('click', onClick);
    document.body.append(button);
  });
  afterEach(() => {
    fireEvent.pointerDown(document.body);
    button.remove();
    vi.useRealTimers();
  });

  it('drops only the click of the release', () => {
    ignoreReleaseClick(onDone);
    fireEvent.touchEnd(document.body);
    fireEvent.click(button, { detail: 1 });
    expect(onClick).not.toHaveBeenCalled();
    expect(onDone).toHaveBeenCalledTimes(1);
    fireEvent.click(button, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('lets the next tap through when the release produced no click', () => {
    ignoreReleaseClick(onDone);
    fireEvent.touchEnd(document.body);
    fireEvent.pointerDown(button);
    fireEvent.click(button, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('keeps waiting while the finger is down and expires after the release', () => {
    ignoreReleaseClick(onDone);
    vi.advanceTimersByTime(10_000);
    expect(onDone).not.toHaveBeenCalled();
    fireEvent.touchEnd(document.body);
    vi.advanceTimersByTime(RELEASE_CLICK_MS);
    expect(onDone).toHaveBeenCalledTimes(1);
    fireEvent.click(button, { detail: 1 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('never drops keyboard clicks', () => {
    ignoreReleaseClick(onDone);
    fireEvent.click(button, { detail: 0 });
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
