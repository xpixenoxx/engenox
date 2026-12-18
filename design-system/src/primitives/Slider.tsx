// design-system/src/primitives/Slider.tsx
// Slider — 4-position autonomy dial (snapped positions)

import * as React from 'react';
import * as SliderPrimitive from '@radix-ui/react-slider';
import { clsx } from 'clsx';

// Radix Slider uses number[] for multi-thumb but accepts number for single-thumb
// We override to support both for flexibility
export type SliderProps = Omit<React.ComponentPropsWithoutRef<typeof SliderPrimitive.Root>, 'value' | 'defaultValue' | 'onValueChange' | 'disabled'> & {
  marks?: { value: number; label: string }[];
  value?: number | number[] | undefined;
  defaultValue?: number | number[] | undefined;
  disabled?: boolean | undefined;
  onValueChange?: ((value: number | number[]) => void) | undefined;
};

const Slider = React.forwardRef<
  React.ElementRef<typeof SliderPrimitive.Root>,
  SliderProps
>(({ className, marks, value, defaultValue, disabled, onValueChange, ...props }, ref) => (
  <SliderPrimitive.Root
    ref={ref}
    className={clsx('relative flex w-full touch-none select-none items-center', className)}
    {...(value !== undefined ? { value: Array.isArray(value) ? value : [value] } : {})}
    {...(defaultValue !== undefined ? { defaultValue: Array.isArray(defaultValue) ? defaultValue : [defaultValue] } : {})}
    {...(disabled !== undefined ? { disabled } : {})}
    {...(onValueChange !== undefined ? { onValueChange: (vals: number[]) => onValueChange(vals) } : {})}
    {...props}
  >
    <SliderPrimitive.Track className="relative h-2 w-full grow overflow-hidden rounded-full bg-surface-muted">
      <SliderPrimitive.Range className="absolute h-full bg-brand" />
    </SliderPrimitive.Track>
    {marks && marks.map((mark) => {
      const minVal = typeof props.min === 'number' ? props.min : 0;
      const maxVal = typeof props.max === 'number' ? props.max : 3;
      const span = maxVal - minVal || 1;
      const pct = Math.max(0, Math.min(100, ((mark.value - minVal) / span) * 100));
      const translate = pct <= 0 ? 'translateX(0%)' : pct >= 100 ? 'translateX(-100%)' : 'translateX(-50%)';
      return (
        <div
          key={mark.value}
          className="absolute bottom-full mb-2 whitespace-nowrap text-body-xs text-text-muted font-mono"
          style={{ left: `${pct}%`, transform: translate }}
        >
          {mark.label}
        </div>
      );
    })}
    <SliderPrimitive.Thumb
      className={clsx(
        'block h-5 w-5 rounded-full border-2 border-surface-raised bg-brand shadow-sm',
        'transition-transform duration-fast',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-offset-2',
        'disabled:pointer-events-none disabled:opacity-50'
      )}
    />
  </SliderPrimitive.Root>
));
Slider.displayName = SliderPrimitive.Root.displayName;

export { Slider };