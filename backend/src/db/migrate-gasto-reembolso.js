require('dotenv').config();
const { pool, query } = require('../config/db');

// Agrega 'reembolso' al tipo de gasto de los comprobantes. Los reembolsos se
// registran como comprobante pero no se listan en el informe de comisión 7.1.
(async () => {
  console.log('Agregando reembolso a viaticos_gastos.categoria...\n');

  const [col] = await query(
    `SELECT COLUMN_TYPE FROM INFORMATION_SCHEMA.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'viaticos_gastos' AND COLUMN_NAME = 'categoria'`
  );
  if (!col) throw new Error('Falta viaticos_gastos.categoria: corre primero migrate:gasto-categoria');
  if (String(col.COLUMN_TYPE).includes("'reembolso'")) {
    console.log('  · reembolso ya existe');
  } else {
    await query(
      `ALTER TABLE viaticos_gastos
       MODIFY COLUMN categoria ENUM('vuelos','hospedaje','alimentos','transporte','otros','reembolso') NULL`
    );
    console.log('  ✓ viaticos_gastos.categoria incluye reembolso');
  }

  console.log('\nListo.');
  await pool.end();
})().catch(async (err) => {
  console.error('Error:', err);
  await pool.end();
  process.exit(1);
});
