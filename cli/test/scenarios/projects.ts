/** The plug-in projects of the samples: their model next to the .csproj, the sources and the build output. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pluginFiles } from '../support.ts';
import { writeBuild } from './registrations.ts';

export const CONTOSO = 'Contoso.Crm.Plugins/Contoso.Crm.Plugins.dv.plugin.yaml';
export const LEGACY = 'Legacy.Plugins/Legacy.Plugins.dv.plugin.yaml';
export const CONTOSO_CLASSES = ['OrderPreCreate', 'OrderStatusChanged', 'OrderPreDelete', 'RecalculateOrderApi'];
const PROJECTS = { 'Contoso.Crm.Plugins': CONTOSO_CLASSES, 'Legacy.Plugins': ['AccountAddressSync'] };

const inNamespace = (project: string, classes: readonly string[]): string[] => classes.map((c) => `${project}.${c}`);

export const buildContoso = (src: string, version: string, classes: readonly string[] = CONTOSO_CLASSES): void => {
  const project = 'Contoso.Crm.Plugins';
  writeBuild(path.join(src, project, 'bin', 'Release', `prfx_${project}.${version}.nupkg`), inNamespace(project, classes), version);
};
export const buildLegacy = (src: string, classes: readonly string[] = PROJECTS['Legacy.Plugins']): void => {
  const project = 'Legacy.Plugins';
  writeBuild(path.join(src, project, 'bin', 'Release', 'net48', `${project}.dll`), inNamespace(project, classes));
};

export function layOutProjects(src: string): void {
  const { samples } = pluginFiles('plugins');
  for (const [project, classes] of Object.entries(PROJECTS)) {
    const folder = path.join(src, project);
    fs.mkdirSync(folder, { recursive: true });
    fs.copyFileSync(path.join(samples, `${project}.dv.plugin.yaml`), path.join(folder, `${project}.dv.plugin.yaml`));
    fs.writeFileSync(path.join(folder, `${project}.csproj`), '<Project Sdk="Microsoft.NET.Sdk" />\n');
    fs.writeFileSync(path.join(folder, 'Plugins.cs'), `namespace ${project};\n\npublic abstract class PluginBase : IPlugin { }\n` +
      classes.map((c) => `public sealed class ${c} : PluginBase { }\n`).join(''));
  }
  buildContoso(src, '1.0.0');
  buildLegacy(src);
}
