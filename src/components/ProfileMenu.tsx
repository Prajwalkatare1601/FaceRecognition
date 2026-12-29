import React, { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, LogOut, Settings, User } from 'lucide-react';

interface ProfileMenuProps {
  userEmail: string | null | undefined;
  gymName: string | null | undefined;
  gymLogoUrl?: string | null;
  onOpenSettings: () => void;
  onSignOut: () => void;
}

export function ProfileMenu({
  userEmail,
  gymName,
  gymLogoUrl,
  onOpenSettings,
  onSignOut,
}: ProfileMenuProps): React.JSX.Element {
  const triggerId = useId();
  const popoverId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [isOpen, setIsOpen] = useState<boolean>(false);
  const [imgError, setImgError] = useState<boolean>(false);

  useEffect(() => {
    setImgError(false);
  }, [gymLogoUrl]);

  const showLogo = Boolean(gymLogoUrl && !imgError);

  const initials = (() => {
    if (!userEmail) return null;
    const local = userEmail.split('@')[0] ?? '';
    const parts = local.split(/[._-]+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    }
    return local.slice(0, 2).toUpperCase() || null;
  })();

  useEffect(() => {
    const pop = popoverRef.current;
    if (!pop) return;

    const positionFallback = () => {
      if (typeof CSS !== 'undefined' && CSS.supports('position-area: block-end')) return;
      const trigger = triggerRef.current;
      if (!trigger) return;
      const rect = trigger.getBoundingClientRect();
      const popWidth = pop.offsetWidth || 240;
      const left = Math.max(12, Math.min(rect.right - popWidth, window.innerWidth - popWidth - 12));
      const top = rect.bottom + 8;
      pop.style.left = `${left}px`;
      pop.style.top = `${top}px`;
    };

    const handleToggle = (e: Event) => {
      const toggleEvent = e as ToggleEvent;
      const open = toggleEvent.newState === 'open';
      setIsOpen(open);
      if (open) {
        positionFallback();
      }
    };

    pop.addEventListener('toggle', handleToggle);
    return () => {
      pop.removeEventListener('toggle', handleToggle);
    };
  }, []);

  const closePopover = () => {
    const pop = popoverRef.current;
    if (pop && typeof pop.hidePopover === 'function') {
      try {
        pop.hidePopover();
      } catch {
        // Already closed
      }
    }
  };

  return (
    <div className="profile-menu-wrap">
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        className="profile-trigger-btn"
        aria-label="Account and settings"
        aria-expanded={isOpen}
        aria-controls={popoverId}
        {...({ popoverTarget: popoverId, popoverTargetAction: 'toggle' } as Record<string, string>)}
      >
        <span className={`profile-avatar${showLogo ? ' has-logo' : ''}`} aria-hidden="true">
          {showLogo ? (
            <img
              key={gymLogoUrl}
              src={gymLogoUrl!}
              alt=""
              className="profile-avatar-img"
              onError={() => setImgError(true)}
            />
          ) : (
            initials ?? <User size={16} />
          )}
        </span>
        <ChevronDown
          size={14}
          aria-hidden="true"
          className={isOpen ? 'profile-chevron open' : 'profile-chevron'}
        />
      </button>

      <div
        ref={popoverRef}
        id={popoverId}
        {...({ popover: 'auto' } as Record<string, string>)}
        className="profile-popover"
        aria-labelledby={triggerId}
      >
        <div className="profile-popover-header">
          <span className={`profile-popover-avatar${showLogo ? ' has-logo' : ''}`} aria-hidden="true">
            {showLogo ? (
              <img
                key={gymLogoUrl}
                src={gymLogoUrl!}
                alt=""
                className="profile-avatar-img"
                onError={() => setImgError(true)}
              />
            ) : (
              initials ?? <User size={18} />
            )}
          </span>
          <div className="profile-popover-meta">
            <strong className="profile-popover-email">{userEmail ?? 'Administrator'}</strong>
            {gymName && <span className="profile-popover-gym">{gymName}</span>}
          </div>
        </div>

        <hr className="profile-popover-divider" aria-hidden="true" />

        <div className="profile-popover-actions">
          <button
            type="button"
            className="profile-popover-item"
            onClick={() => {
              closePopover();
              onOpenSettings();
            }}
          >
            <Settings size={16} aria-hidden="true" />
            <span>Settings</span>
          </button>

          <button
            type="button"
            className="profile-popover-item profile-popover-item-danger"
            onClick={() => {
              closePopover();
              onSignOut();
            }}
          >
            <LogOut size={16} aria-hidden="true" />
            <span>Sign Out</span>
          </button>
        </div>
      </div>
    </div>
  );
}
