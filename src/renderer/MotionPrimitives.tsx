import { useEffect, useState } from 'react';
import { useSpring } from 'motion/react';

export const SPRING_SNAPPY = {
  type: 'spring' as const,
  stiffness: 460,
  damping: 34,
  mass: 0.7,
};

export const SPRING_GENTLE = {
  type: 'spring' as const,
  stiffness: 320,
  damping: 28,
  mass: 0.85,
};

export function AnimatedNumber({ value }: { value: number }) {
  const spring = useSpring(value, { stiffness: 180, damping: 24, mass: 0.8 });
  const [display, setDisplay] = useState(value);

  useEffect(() => {
    spring.set(value);
  }, [spring, value]);

  useEffect(() => {
    return spring.on('change', (latest) => {
      setDisplay(Math.round(latest));
    });
  }, [spring]);

  return <>{display.toLocaleString()}</>;
}
