// The original headphone mascot appears only when there is no character stage.
export function Horizon() {
  return (
    <svg className="horizon" viewBox="0 0 360 184" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id="p-ice" x1="0" y1="0" x2="0.28" y2="1">
          <stop stopColor="#fcfdff" />
          <stop offset=".64" stopColor="#d7e4fa" />
          <stop offset="1" stopColor="#9bb6e6" />
        </linearGradient>
      </defs>
      <circle cx="180" cy="92" r="80" fill="var(--soft)" />
      <g stroke="var(--accent)" opacity=".5">
        <path d="M64 107h25m-10-5v10m193-52h21m-11-6v12M68 54h20m-20 4h10M263 138h28" />
        <path d="M108 35a93 93 0 0 1 45-28m116 111a90 90 0 0 1-24 38" strokeDasharray="1 5" strokeWidth="4" />
      </g>
      <path
        d="m93 66 2 7 7 2-7 2-2 7-2-7-7-2 7-2zm171 18 4 9 8 3-8 3-4 9-3-9-9-3 9-3z"
        fill="var(--signal)"
      />
      <g stroke="#263b61" strokeWidth="2.5" strokeLinejoin="round" strokeLinecap="round">
        <path
          d="M180 30q58 0 60 72l8 42-16-8 3 12-50 9-61-10 1-13-13 9q8-26 7-49 3-61 61-64Z"
          fill="url(#p-ice)"
        />
        <path d="M124 87a56 60 0 0 1 112 0" strokeWidth="11" />
        <path d="M124 87a56 60 0 0 1 112 0" stroke="#668bd6" strokeWidth="4" />
        <path d="M167 129q-27 1-33 31 43 26 92 0-9-24-34-31" fill="#354c76" />
        <path d="m140 149 11-15 27 14 29-16 12 14-35 16h-12z" fill="#f6f8ff" />
        <path d="M180 150v19m7-14 10-5" stroke="#ff6276" strokeWidth="4" />
        <path d="M129 98a51 44 0 1 1 102 0q0 43-51 45-51-3-51-45Z" fill="#fff1ec" />
        {[156, 204].map((x) => (
          <g key={x} transform={'translate(' + x + ' 102)'}>
            <path d="M-7-1v5q0 13 7 12t7-12v-5" fill="#35528a" />
            <path d="M-3 11q4 3 7-1" stroke="#8edfff" />
            <path d="M-11-1H9" strokeWidth="4" />
            <circle cx="-2" cy="3.5" r="2" stroke="none" fill="white" />
          </g>
        ))}
        <path d="m177 127 6-1" />
        <path d="M141 120h8m62 0h8" stroke="#ffb5bf" strokeWidth="5" />
        <path
          d="M124 108q-8-68 52-72 60-3 61 58l-8 32-10-34-12-15 3 15-22-16 2 17-16-11-9 12 4-26-26 27 2-11-9 42Z"
          fill="url(#p-ice)"
        />
        <path d="M175 36q-4-16 16-22-9 11-6 21" fill="#e4efff" />
        <path d="M144 66q10-11 19-13m7-2 4-1" stroke="white" strokeWidth="6" />
        <path d="m205 62 13-5m-9 12 12-5" stroke="#ec526b" strokeWidth="4" />
        {[1, -1].map((k) => (
          <g key={k} transform={'translate(180 0) scale(' + k + ' 1)'}>
            <path d="m-60 82-7 7 1 25 9 6" fill="#5d8cca" />
            <rect x="-61" y="80" width="14" height="42" rx="6" fill="#354e75" />
            <path d="M-55 91v16" stroke={k === 1 ? '#9ddfff' : '#ff7182'} strokeWidth="3" />
          </g>
        ))}
      </g>
    </svg>
  );
}
