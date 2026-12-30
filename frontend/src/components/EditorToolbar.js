import { memo } from "react"

/**
 * Static markup for Quill's toolbar module. It is memoised with no props so
 * React never re-renders (and therefore never fights Quill over) the DOM that
 * Quill rewrites when it builds its pickers.
 */
function EditorToolbar({ toolbarRef, className }) {
  return (
    <div ref={toolbarRef} className={className} role="toolbar" aria-label="Formatting">
      <span className="ql-formats">
        <select className="ql-header" defaultValue="" aria-label="Text style">
          <option value="1">Heading 1</option>
          <option value="2">Heading 2</option>
          <option value="3">Heading 3</option>
          <option value="4">Heading 4</option>
          <option value="">Normal</option>
        </select>
        <select className="ql-font" defaultValue="" aria-label="Font"></select>
      </span>
      <span className="ql-formats">
        <button type="button" className="ql-bold" aria-label="Bold" title="Bold" />
        <button type="button" className="ql-italic" aria-label="Italic" title="Italic" />
        <button type="button" className="ql-underline" aria-label="Underline" title="Underline" />
        <button type="button" className="ql-strike" aria-label="Strikethrough" title="Strikethrough" />
      </span>
      <span className="ql-formats">
        <select className="ql-color" aria-label="Text colour"></select>
        <select className="ql-background" aria-label="Highlight colour"></select>
      </span>
      <span className="ql-formats">
        <button type="button" className="ql-link" aria-label="Link" title="Link" />
        <button type="button" className="ql-script" value="sub" aria-label="Subscript" title="Subscript" />
        <button type="button" className="ql-script" value="super" aria-label="Superscript" title="Superscript" />
      </span>
      <span className="ql-formats">
        <select className="ql-align" aria-label="Alignment"></select>
      </span>
      <span className="ql-formats">
        <button type="button" className="ql-list" value="ordered" aria-label="Numbered list" title="Numbered list" />
        <button type="button" className="ql-list" value="bullet" aria-label="Bulleted list" title="Bulleted list" />
        <button type="button" className="ql-indent" value="-1" aria-label="Decrease indent" title="Decrease indent" />
        <button type="button" className="ql-indent" value="+1" aria-label="Increase indent" title="Increase indent" />
      </span>
      <span className="ql-formats">
        <button type="button" className="ql-blockquote" aria-label="Quote" title="Quote" />
        <button type="button" className="ql-code-block" aria-label="Code block" title="Code block" />
        <button type="button" className="ql-image" aria-label="Insert image" title="Insert image" />
      </span>
      <span className="ql-formats">
        <button type="button" className="ql-clean" aria-label="Clear formatting" title="Clear formatting" />
      </span>
    </div>
  )
}

export default memo(EditorToolbar)
