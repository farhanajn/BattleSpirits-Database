import React from 'react';

type AppLogoSize = 'xs' | 'sm' | 'md' | 'lg';

interface AppLogoProps {
  size?: AppLogoSize;
  className?: string;
  alt?: string;
  paddedFrame?: boolean;
}

const SIZE_CLASSES: Record<AppLogoSize, string> = {
  xs: 'h-6 sm:h-7',
  sm: 'h-7 sm:h-8',
  md: 'h-8 sm:h-9 lg:h-11',
  lg: 'h-10 sm:h-12',
};

export const AppLogo: React.FC<AppLogoProps> = ({
  size = 'md',
  className = '',
  alt = 'Battle Spirits Trading Card Game',
  paddedFrame = false,
}) => {
  return (
    <span
      className={`inline-flex items-center justify-center rounded-lg bg-white shrink-0 select-none ${
        paddedFrame ? 'px-2 py-1 shadow-xs' : 'dark:px-2 dark:py-0.5'
      } ${className}`}
    >
      <img
        src="/assets/battle-spirits-logo.png"
        alt={alt}
        width={484}
        height={158}
        decoding="async"
        draggable={false}
        className={`${SIZE_CLASSES[size]} w-auto max-w-full object-contain object-center select-none pointer-events-none block`}
      />
    </span>
  );
};
