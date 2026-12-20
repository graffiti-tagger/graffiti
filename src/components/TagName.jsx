import { TAG_BY_KEY } from '../data/tags.js'
import { tagHint } from '../data/tagHints.js'

/** The id of the hidden text that describes a tag name, for aria-describedby. */
export const tagHintId = (scope, key) => `tag-hint-${scope}-${key}`.replace(/[^A-Za-z0-9_-]/g, '_')

/**
 * A tag's display name, with where it is stored in each format as a hover
 * (title), as a tooltip on focus, and as hidden text the name, or the control
 * that passes hintId to aria-describedby, is described by. With fmt, only
 * that format. focusable={false} inside a control that is itself focusable.
 */
export default function TagName({ tagKey, label, fmt, hintId, focusable = true }) {
  const tag = TAG_BY_KEY[tagKey]
  const text = label ?? tag?.label ?? tagKey
  const hint = tagHint(tag, { fmt, tagByKey: TAG_BY_KEY })
  if (!hint) return text
  return (
    <>
      <span
        className="tag-name"
        title={hint}
        data-hint={hint}
        tabIndex={focusable ? 0 : undefined}
        aria-describedby={hintId}
      >{text}</span>
      {hintId && <span id={hintId} hidden>{hint}</span>}
    </>
  )
}
