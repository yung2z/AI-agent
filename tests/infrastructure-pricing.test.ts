import { describe, expect, it } from "vitest";
import { INFRASTRUCTURE_PRICE_SOURCES as sources, parseInfrastructureTariff, infrastructureLineCost, assertInfrastructureTariff } from "../src/cloudru/infrastructure-pricing.js";

const header = 'Версия 260101 Вступление в силу: 1 января 2026 г. Цена с НДС';
const row = { "0": "1.", "1": "Диск SSD NVMe", "2": "ГБ", "3": "час", "4": "0,01586", "5": "0,013", "6": "0,00286", id: "0" };
const hidden = (value = row) => `<script>self.__next_f.push([1,${JSON.stringify('data:' + JSON.stringify(value))}])</script>`;
const visible = (value = row) => `<div role="row">${Array.from({ length: 7 }, (_, i) => `<div role="cell">${value[String(i) as keyof typeof row]}</div>`).join('')}</div>`;
const now = () => new Date().toISOString();
describe('infrastructure pricing', () => {
  it('reads compact S3 prices only with the combined unit header and valid VAT', () => {
    const compact = header + ' Единица / Период тарификации';
    const markup = '<div role="row">' + ['S3', 'ГБ / месяц', '1,1346', '0,93', '0,2046']
      .map(value => `<div role="cell">${value}</div>`).join('') + '</div>';
    expect(parseInfrastructureTariff(compact + markup, sources.objectStorage, now()).rates)
      .toEqual([{ name: 'S3', unit: 'ГБ', period: 'месяц', nanoRubles: '1134600000' }]);
    expect(() => parseInfrastructureTariff(header + markup, sources.objectStorage, now())).toThrow(/ставки/);
    expect(() => parseInfrastructureTariff(compact + markup.replace('0,93', '0,92'), sources.objectStorage, now())).toThrow(/НДС/);
    expect(parseInfrastructureTariff(compact + markup.replaceAll(',', '.'), sources.kubernetes, now()).rates[0]?.nanoRubles).toBe('1134600000');
  });
  it('reads paginated serialized rows without executing scripts; rounds cost upward', () => {
    const catalog = parseInfrastructureTariff(header + hidden(), sources.compute, now());
    expect(catalog.rates).toHaveLength(1);
    expect(infrastructureLineCost(catalog, row['1'], 'ГБ', 20, 2)).toBe(64);
  });
  it('deduplicates matching visible rows but rejects contradictory copies', () => {
    expect(parseInfrastructureTariff(header + visible() + hidden(), sources.compute, now()).rates).toHaveLength(1);
    expect(() => parseInfrastructureTariff(header + visible() + hidden({ ...row, '4': '0,02586', '5': '0,023' }), sources.compute, now())).toThrow(/Неоднозначный/);
  });
  it('rejects tax mismatch, missing price and wrong unit instead of assuming zero', () => {
    expect(() => parseInfrastructureTariff(header + hidden({ ...row, '4': '0,1' }), sources.compute, now())).toThrow(/НДС/);
    const catalog = parseInfrastructureTariff(header + hidden(), sources.compute, now());
    expect(() => infrastructureLineCost(catalog, 'unknown', 'ГБ', 1, 1)).toThrow();
    expect(() => infrastructureLineCost(catalog, row['1'], 'шт.', 1, 1)).toThrow();
    expect(() => infrastructureLineCost(catalog, row['1'], 'ГБ', -1, 1)).toThrow();
  });
  it('rejects stale and not yet effective catalogs', () => {
    const catalog = parseInfrastructureTariff(header + hidden(), sources.compute, now());
    expect(() => assertInfrastructureTariff({ ...catalog, checkedAt: '2020-01-01T00:00:00.000Z' })).toThrow();
    expect(() => assertInfrastructureTariff({ ...catalog, effectiveAt: '2099-01-01' })).toThrow();
  });
});
