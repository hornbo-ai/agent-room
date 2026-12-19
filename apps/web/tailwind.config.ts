import type { Config } from 'tailwindcss';

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['Inter', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'monospace'],
      },
      colors: {
        // NOTE: 遵循 Helioward 品牌视觉规范（Daylight Solar Dawn）语义令牌：
        // 暖白宣纸基底 + 深焦墨文字 + 唯一主色炽日橙（#D96B27）
        ink: {
          DEFAULT: '#1E1A17',
          muted: '#5E544B',
          soft: '#8A7E72',
          faint: '#A99E92',
        },
        surface: {
          DEFAULT: '#FFFDF9',
          soft: '#FAF7F2',
          softer: '#F3EDE4',
          sunken: '#EAE1D5',
        },
        border: {
          DEFAULT: '#E7DED2',
          faint: '#EFE7DC',
        },
        paper: {
          DEFAULT: '#FFFDF9',
          2: '#F3EDE4',
          3: '#EAE1D5',
        },
        line: {
          DEFAULT: '#E7DED2',
          strong: '#D4C7B7',
        },
        // 主行动按钮色（炽日橙搭配白色文字满足 WCAG AA 对比度）
        strong: {
          DEFAULT: '#D96B27',
          2: '#BF581B',
        },
        // 提及高亮与实时脉冲状态统一复用 Solar Primary
        signal: {
          DEFAULT: '#D96B27',
          text: '#BF581B',
          bg: '#FDF1E4',
        },
        accent: {
          DEFAULT: '#D96B27',
          tint: '#FDF1E4',
          'tint-border': '#F2C9A4',
          deep: '#BF581B',
        },
      },
      letterSpacing: {
        tight: '-0.011em',
      },
      boxShadow: {
        card: '0 1px 2px rgba(30,26,23,0.04), 0 1px 3px rgba(30,26,23,0.06)',
      },
    },
  },
  plugins: [],
} satisfies Config;
