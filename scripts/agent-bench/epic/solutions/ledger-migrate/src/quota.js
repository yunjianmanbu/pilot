/** 多租户额度占用：先整体校验再逐个占用，任一租户超额就一个都不记。 */
export function chargeQuota({ charges, tenants } = {}) {
  if (!Array.isArray(charges)) throw new RangeError('charges 必须是数组')
  if (!tenants || typeof tenants.charge !== 'function') throw new RangeError('缺少 tenants')

  const wanted = new Map()
  for (const charge of charges) {
    if (!charge || typeof charge.tenantId !== 'string' || charge.tenantId === '') {
      throw new RangeError('缺少 tenantId')
    }
    if (!Number.isInteger(charge.cents) || charge.cents <= 0) {
      throw new RangeError('金额必须是正整数分：' + charge.tenantId)
    }
    wanted.set(charge.tenantId, (wanted.get(charge.tenantId) ?? 0) + charge.cents)
  }

  for (const [id, cents] of wanted) {
    if (tenants.availableCents(id) < cents) throw new Error('credit limit exceeded: ' + id)
  }
  for (const [id, cents] of wanted) tenants.charge(id, cents)

  const byTenant = {}
  for (const id of [...wanted.keys()].sort()) {
    const count = charges.filter((charge) => charge.tenantId === id).length
    byTenant[id] = { count, cents: wanted.get(id) }
  }
  return { charged: charges.length, byTenant }
}
