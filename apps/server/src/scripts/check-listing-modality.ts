import { prisma } from '../lib/prisma.js';
import { checkModality } from '../lib/listing-modality.js';

/**
 * Conferência da modalidade antes de alinhar os campos antigos (P1 · Aprovação e
 * disponibilidade). `operationType` é a fonte; `category`/`billingCycle` deveriam só repeti-la.
 *
 * - FILLABLE: falta ou sobra só o ciclo antigo (ex.: venda com "mês", aluguel sem ciclo).
 *   Completar a partir da modalidade não muda o que o anúncio quer dizer.
 * - CONFLICT: os campos antigos dizem outra modalidade (venda × aluguel, ou mês × noite) — muda a
 *   unidade do preço. Só a pessoa responsável sabe qual vale: lista para conferência, nunca altera.
 *
 * Padrão: só consulta. Com --apply, alinha apenas os FILLABLE.
 * Rodar: npx tsx src/scripts/check-listing-modality.ts [--apply]
 * Produção: docker compose exec api node dist/scripts/check-listing-modality.js [--apply]
 */
const apply = process.argv.includes('--apply');
try {
  const listings = await prisma.listing.findMany({
    select: { id: true, name: true, status: true, operationType: true, category: true, billingCycle: true, price: true },
    orderBy: { createdAt: 'asc' },
  });
  const fillable: { id: string; expected: { category: string; billingCycle: string | null } }[] = [];
  const conflicts: Record<string, unknown>[] = [];
  for (const l of listings) {
    const check = checkModality(l);
    if (check.kind === 'FILLABLE') fillable.push({ id: l.id, expected: check.expected });
    if (check.kind === 'CONFLICT') {
      conflicts.push({ id: l.id, nome: l.name.slice(0, 40), status: l.status, preco: l.price, operationType: l.operationType, categoria: l.category, ciclo: l.billingCycle, camposAntigosDizem: check.legacySays });
    }
  }
  console.log(`${listings.length} anúncio(s) conferido(s): ${listings.length - fillable.length - conflicts.length} coerente(s), ${fillable.length} para completar, ${conflicts.length} em conflito.`);
  if (conflicts.length) {
    console.log('Conflitos (precisam de conferência humana; nada é alterado):');
    console.table(conflicts);
  }
  if (apply && fillable.length) {
    for (const f of fillable) await prisma.listing.update({ where: { id: f.id }, data: f.expected });
    console.log(`${fillable.length} anúncio(s) completado(s) a partir da modalidade.`);
  } else if (fillable.length) console.log('Somente consulta. Repita com --apply para completar os campos antigos.');
} finally {
  await prisma.$disconnect();
}
