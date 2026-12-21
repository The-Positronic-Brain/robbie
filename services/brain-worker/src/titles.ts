/**
 * Model-written titles for untitled notes are off unless the operator turned them on.
 *
 * The deterministic title (first sentence) needs no model and is always set. This switch only
 * decides whether a `title_note` job is also queued, for a worker that announces that
 * capability (it needs the same model endpoint as claim extraction).
 */
export function modelTitlesEnabled(): boolean {
  return process.env.ROBBIE_MODEL_TITLES_ENABLED === '1';
}
