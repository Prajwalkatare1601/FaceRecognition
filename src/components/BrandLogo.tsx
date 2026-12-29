import React, { useEffect, useState } from 'react';

interface BrandLogoProps {
  size?: number;
  className?: string;
}

export function BrandLogo({ size = 24, className }: BrandLogoProps): React.JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={className}
    >
      {/* Outer AI scan brackets */}
      <path
        d="M5 10V7C5 5.89543 5.89543 5 7 5H10M22 5H25C26.1046 5 27 5.89543 27 7V10M27 22V25C27 26.1046 26.1046 27 25 27H22M10 27H7C5.89543 27 5 26.1046 5 25V22"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.65"
      />
      {/* Stylized Eye contour */}
      <path
        d="M6.5 16C9.2 11.7 12.4 9.75 16 9.75C19.6 9.75 22.8 11.7 25.5 16C22.8 20.3 19.6 22.25 16 22.25C12.4 22.25 9.2 20.3 6.5 16Z"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinejoin="round"
      />
      {/* Intelligent Iris */}
      <circle cx="16" cy="16" r="3.4" fill="currentColor" />
      <circle cx="17.1" cy="14.9" r="1.05" fill="var(--bg-surface, #06090f)" />
    </svg>
  );
}

interface GymLogoProps {
  logoUrl?: string | null;
  gymName?: string | null;
  size?: number;
  className?: string;
}

export function GymLogo({
  logoUrl,
  gymName,
  size = 24,
  className,
}: GymLogoProps): React.JSX.Element {
  const [imgError, setImgError] = useState(false);

  useEffect(() => {
    setImgError(false);
  }, [logoUrl]);

  if (logoUrl && !imgError) {
    return (
      <img
        key={logoUrl}
        src={logoUrl}
        alt={gymName ? `${gymName} logo` : 'Gym logo'}
        className="gym-logo-img"
        onError={() => setImgError(true)}
      />
    );
  }

  return <BrandLogo size={size} className={className} />;
}
