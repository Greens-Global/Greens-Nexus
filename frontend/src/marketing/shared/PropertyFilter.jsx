import { useEffect, useRef, useState } from 'react'
import { ChevronDown, GitCompare, ArrowLeft } from 'lucide-react'
import { C, FONT } from '../theme'
import { useMarketingScope } from './locationScope'

// The one Location picker on every Marketing page (Neil, 12/04/2026): All,
// then the location groups the person sees (Storage, Medical...), then the
// properties. A group and a property are one choice - picking either clears
// the other. `withGroups={false}` keeps a picker that is not about places
// (SEO's regions) to its own list.
export default function PropertyFilter({ value, options, onChange, allLabel = 'All Properties', onCompare, compareLabel = 'Compare Properties', align = 'left', withGroups = true }) {
  const scope = useMarketingScope()
  const groups = withGroups ? scope.groups || [] : []
  const group = withGroups ? scope.group || '' : ''
  const pickedGroup = groups.find((g) => g.id === group)
  const side = align === 'right' ? { right: 0 } : { left: 0 }
  const [open, setOpen] = useState(false)
  const [compareMode, setCompareMode] = useState(false)
  const [checked, setChecked] = useState(new Set())
  const ref = useRef(null)

  useEffect(() => {
    function onClick(e) {
      if (ref.current && !ref.current.contains(e.target)) {
        setOpen(false)
        setCompareMode(false)
      }
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [])

  function toggleChecked(o) {
    setChecked((prev) => {
      const next = new Set(prev)
      if (next.has(o)) next.delete(o)
      else next.add(o)
      return next
    })
  }

  function submitCompare() {
    if (!onCompare || checked.size < 2) return
    onCompare(Array.from(checked))
    setOpen(false)
    setCompareMode(false)
  }

  function optionButtonStyle(selected) {
    return {
      width: '100%',
      textAlign: 'left',
      padding: '6px 10px',
      borderRadius: 6,
      fontSize: 13,
      background: selected ? C.gray100 : 'transparent',
      fontWeight: selected ? 500 : 400,
      color: selected ? C.gray900 : C.gray600,
      border: 'none',
      cursor: 'pointer',
    }
  }

  return (
    <div style={{ position: 'relative', fontFamily: FONT }} ref={ref}>
      <button
        onClick={() => setOpen((o) => !o)}
        onMouseEnter={(e) => (e.currentTarget.style.background = C.gray50)}
        onMouseLeave={(e) => (e.currentTarget.style.background = C.white)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '8px 12px',
          borderRadius: 8,
          border: '1px solid ' + C.gray200,
          background: C.white,
          fontSize: 13,
          fontWeight: 500,
          color: C.gray700,
          cursor: 'pointer',
        }}
      >
        {pickedGroup ? pickedGroup.name : value}
        <ChevronDown size={14} color={C.gray400} />
      </button>

      {open && !compareMode && (
        <div
          style={{
            position: 'absolute',
            ...side,
            marginTop: 8,
            width: 224,
            maxHeight: 420,
            overflowY: 'auto',
            borderRadius: 12,
            border: '1px solid ' + C.gray200,
            background: C.white,
            boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1), 0 4px 6px -4px rgba(0,0,0,0.1)',
            zIndex: 20,
            padding: 6,
          }}
        >
          <button
            onClick={() => {
              if (group) scope.onGroupChange('')
              onChange(allLabel)
              setOpen(false)
            }}
            onMouseEnter={(e) => {
              if (value !== allLabel || group) e.currentTarget.style.background = C.gray50
            }}
            onMouseLeave={(e) => {
              if (value !== allLabel || group) e.currentTarget.style.background = 'transparent'
            }}
            style={optionButtonStyle(value === allLabel && !group)}
          >
            {allLabel}
          </button>
          {groups.length > 0 && (
            <>
              <div style={{ padding: '8px 10px 4px', fontSize: 12, fontWeight: 600, color: C.gray500 }}>Groups</div>
              {groups.map((g) => (
                <button
                  key={g.id}
                  onClick={() => {
                    scope.onGroupChange(g.id)
                    onChange(allLabel)
                    setOpen(false)
                  }}
                  onMouseEnter={(e) => { if (group !== g.id) e.currentTarget.style.background = C.gray50 }}
                  onMouseLeave={(e) => { if (group !== g.id) e.currentTarget.style.background = 'transparent' }}
                  style={optionButtonStyle(group === g.id)}
                >
                  {g.name}
                </button>
              ))}
              <div style={{ padding: '8px 10px 4px', fontSize: 12, fontWeight: 600, color: C.gray500, borderTop: '1px solid ' + C.gray100, marginTop: 4 }}>Properties</div>
            </>
          )}
          {options.map((o) => (
            <button
              key={o}
              onClick={() => {
                if (group) scope.onGroupChange('')
                onChange(o)
                setOpen(false)
              }}
              onMouseEnter={(e) => {
                if (value !== o) e.currentTarget.style.background = C.gray50
              }}
              onMouseLeave={(e) => {
                if (value !== o) e.currentTarget.style.background = 'transparent'
              }}
              style={optionButtonStyle(value === o && !group)}
            >
              {o}
            </button>
          ))}
          {onCompare && (
            <>
              <div style={{ margin: '4px 0', borderTop: '1px solid ' + C.gray100 }} />
              <button
                onClick={() => {
                  setChecked(new Set(options))
                  setCompareMode(true)
                }}
                onMouseEnter={(e) => (e.currentTarget.style.background = C.emerald50)}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                style={{
                  width: '100%',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  textAlign: 'left',
                  padding: '6px 10px',
                  borderRadius: 6,
                  fontSize: 13,
                  color: C.emerald600,
                  fontWeight: 500,
                  background: 'transparent',
                  border: 'none',
                  cursor: 'pointer',
                }}
              >
                <GitCompare size={13} />
                {compareLabel}
              </button>
            </>
          )}
        </div>
      )}

      {open && compareMode && (
        <div
          style={{
            position: 'absolute',
            ...side,
            marginTop: 8,
            width: 224,
            borderRadius: 12,
            border: '1px solid ' + C.gray200,
            background: C.white,
            boxShadow: '0 10px 15px -3px rgba(0,0,0,0.1), 0 4px 6px -4px rgba(0,0,0,0.1)',
            zIndex: 20,
            padding: 6,
          }}
        >
          <button
            onClick={() => setCompareMode(false)}
            onMouseEnter={(e) => (e.currentTarget.style.background = C.gray50)}
            onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '6px 8px',
              borderRadius: 6,
              fontSize: 12,
              fontWeight: 600,
              color: C.gray500,
              background: 'transparent',
              border: 'none',
              cursor: 'pointer',
            }}
          >
            <ArrowLeft size={12} />
            Select Properties
          </button>
          <div style={{ maxHeight: 224, overflowY: 'auto' }}>
            {options.map((o) => (
              <label
                key={o}
                onMouseEnter={(e) => (e.currentTarget.style.background = C.gray50)}
                onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '6px 10px',
                  borderRadius: 6,
                  fontSize: 13,
                  color: C.gray700,
                  cursor: 'pointer',
                }}
              >
                <input
                  type="checkbox"
                  checked={checked.has(o)}
                  onChange={() => toggleChecked(o)}
                  style={{ borderRadius: 4, accentColor: C.emerald600 }}
                />
                {o}
              </label>
            ))}
          </div>
          <div style={{ marginTop: 4, paddingTop: 6, borderTop: '1px solid ' + C.gray100 }}>
            <button
              onClick={submitCompare}
              disabled={checked.size < 2}
              onMouseEnter={(e) => {
                if (checked.size >= 2) e.currentTarget.style.background = C.emerald700
              }}
              onMouseLeave={(e) => {
                if (checked.size >= 2) e.currentTarget.style.background = C.emerald600
              }}
              style={{
                width: '100%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                gap: 6,
                padding: '6px 10px',
                borderRadius: 6,
                fontSize: 13,
                fontWeight: 500,
                background: C.emerald600,
                color: C.white,
                border: 'none',
                opacity: checked.size < 2 ? 0.4 : 1,
                cursor: checked.size < 2 ? 'not-allowed' : 'pointer',
              }}
            >
              <GitCompare size={13} />
              Compare ({checked.size})
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
