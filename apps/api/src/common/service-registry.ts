export const SERVICE_REGISTRY = [
  { value: 'common', label: '공통' },
  { value: 'info', label: '정보조회' },
  { value: 'neis', label: '학교' },
  { value: 'lostark', label: '게임' },
  { value: 'wrua', label: '일정관리' },
  { value: 'alimtalk', label: '알림톡' },
  { value: 'mail', label: '메일' },
  { value: 'payment', label: '결제' },
] as const;

export type ServiceValue = (typeof SERVICE_REGISTRY)[number]['value'];

export function isServiceValue(value: unknown): value is ServiceValue {
  return SERVICE_REGISTRY.some((service) => service.value === value);
}
