export default {
  entry: { index: 'activate.ts' },
  format: 'esm',
  outDir: 'dist',
  dts: false,
  noExternal: [/.*/],
  clean: true,
}
