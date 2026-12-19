interface AgentRoomLogoProps {
  className?: string;
  markClassName?: string;
  wordmarkClassName?: string;
  showWordmark?: boolean;
}

export function AgentRoomLogo({
  className = '',
  markClassName = 'h-9 w-9',
  wordmarkClassName = 'text-lg',
  showWordmark = true,
}: AgentRoomLogoProps) {
  // NOTE: 采用 Helioward 120° 冬至日弧（Solstice Arc）徽标与暖焦墨底座，标识自建可信协作空间
  return (
    <div className={`inline-flex items-center gap-2.5 ${className}`} aria-label="Helioward Room">
      <svg className={markClassName} viewBox="0 0 256 256" fill="none" role="img" aria-hidden="true">
        <defs>
          <linearGradient id="hw-solstice-arc" x1="48" y1="184" x2="208" y2="72" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#FBD38D" />
            <stop offset="100%" stopColor="#D96B27" />
          </linearGradient>
        </defs>
        <rect x="16" y="16" width="224" height="224" rx="56" fill="#1E1A17" />
        {/* 120° 太阳轨道外弧 */}
        <path
          d="M 60 162 A 76 76 0 0 1 196 94"
          stroke="url(#hw-solstice-arc)"
          strokeWidth="22"
          strokeLinecap="round"
        />
        {/* 地平证据基线 */}
        <line x1="60" y1="184" x2="196" y2="184" stroke="#E7DED2" strokeOpacity="0.4" strokeWidth="10" strokeLinecap="round" />
        {/* 核心太阳光点 */}
        <circle cx="136" cy="134" r="24" fill="#D96B27" />
        <circle cx="136" cy="134" r="10" fill="#FFFDF9" />
      </svg>
      {showWordmark && (
        <span className={`${wordmarkClassName} font-bold tracking-tight text-ink`}>
          Helioward <span className="text-accent">Room</span>
        </span>
      )}
    </div>
  );
}
