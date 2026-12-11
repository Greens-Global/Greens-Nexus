import { X } from 'lucide-react';

// A list filter that SHOWS it is on (Neil, 12/10/2026: a filter "doesn't show
// a filter in an obvious color that can be clicked off"). A native select:
// while it holds anything but its "All ..." value it turns the brand color and
// its arrow becomes an X that puts it back to All. One look for every list
// filter in Nexus - the multi-pick twin is ChipMultiSelect's `filter` prop.
//
// `value` / `onChange(value)` (the value, not the event); `allValue` is the
// "show everything" value ('' by default); `label` names the filter for the
// X ("Clear Department"). `wrapStyle` sizes the wrapper inside a flex row
// (a phone's half-row), `style` the select itself.
export default function FilterSelect({ value, onChange, allValue = '', label, className = 'form-input', style, wrapStyle, children, ...rest }) {
  const on = value !== allValue && value != null;
  return (
    <span className="nx-filt-wrap" style={wrapStyle}>
      <select {...rest} className={`${className} nx-filt${on ? ' is-on' : ''}`} value={value}
        onChange={e => onChange(e.target.value)} aria-label={rest['aria-label'] || label}
        style={on ? { ...style, paddingRight: 30 } : style}>
        {children}
      </select>
      {on && (
        <button type="button" className="nx-filt-x" aria-label={`Clear ${label || 'Filter'}`} title={`Clear ${label || 'Filter'}`}
          onClick={() => onChange(allValue)}>
          <X size={13} strokeWidth={2.4} aria-hidden="true" />
        </button>
      )}
    </span>
  );
}
