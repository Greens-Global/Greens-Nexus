// A PDF in hand, shown in place. A computer uses the browser's own viewer in a
// frame. A phone cannot: an iPhone draws a framed PDF as a picture of its first
// page and Android Chrome draws nothing, so someone could approve a letter
// having seen one page of five (phone review, 01/01/2027). There every page is
// drawn here, by the drawer Nexus Sign uses (esign/PdfDoc.jsx), and a pinch or
// a double tap makes the words larger.
import { lazy, Suspense, useEffect, useState } from 'react';
import { LoadingState } from './AsyncState';
import { isTouchScreen } from '../lib/touch';
import usePinchZoom from './esign/usePinchZoom';

const PdfDoc = lazy(() => import('./esign/PdfDoc'));

/** `blob`: the PDF itself (never an address - the page may not fetch a blob: one).
 *  `hash`: what the browser's viewer is told, such as '#toolbar=0'. */
export default function PdfFrame({ blob, title, hash = '', style }) {
  const [touch] = useState(isTouchScreen);
  if (!blob) return null;
  return touch ? <PdfPages blob={blob} title={title} style={style} /> : <Framed blob={blob} title={title} hash={hash} style={style} />;
}

function Framed({ blob, title, hash, style }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const made = URL.createObjectURL(blob);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [blob]);
  return url ? <iframe title={title} src={`${url}${hash}`} style={style} /> : null;
}

function PdfPages({ blob, title, style }) {
  const [zoom, setZoom] = useState(1);
  const { pinchRef, pinchStyle } = usePinchZoom({ zoom, setZoom, min: 1, max: 3 });
  return (
    <div data-pdf-pages role="document" aria-label={title} tabIndex={0}
      style={{ ...style, minWidth: 0, overflowY: 'auto', overscrollBehavior: 'contain', WebkitOverflowScrolling: 'touch', background: 'var(--mist)', boxSizing: 'border-box' }}>
      <div ref={pinchRef} style={{ overflowX: 'auto', padding: 6, ...pinchStyle }}>
        <Suspense fallback={<LoadingState />}>
          <PdfDoc file={blob} zoom={zoom} maxWidth={980 * zoom} labels={false} links />
        </Suspense>
      </div>
    </div>
  );
}
