import { expect, it } from 'vitest';
import { parentFolder, projectGroups } from '../components/projects/groups';

const projects = [
  { name: 'tram', absolute_path: 'D:\\films\\website\\showcase\\film-one' },
  { name: 'sky', absolute_path: 'D:\\films\\productions\\film-two' },
  { name: 'salt', absolute_path: 'D:\\films\\website\\showcase\\film-three\\' },
  { name: 'duel', absolute_path: 'D:\\films\\productions\\film-four' },
  { name: 'qa', absolute_path: 'D:\\studio-qa\\QA' },
  { name: 'home', absolute_path: '/home/me/films/one' },
];

it('groups projects under their parent folder, in list order, or by folder name when sorted by name', () => {
  expect(projectGroups(projects, false).map((group) => [group.label, group.parent, group.projects.map((p) => p.name)])).toEqual([
    ['showcase', 'D:\\films\\website\\showcase', ['tram', 'salt']],
    ['productions', 'D:\\films\\productions', ['sky', 'duel']],
    // Folders of one project each are gathered last, in list order.
    ['', '', ['qa', 'home']],
  ]);
  expect(projectGroups(projects, true).map((group) => group.label)).toEqual(['productions', 'showcase', '']);
  // One lone folder keeps its own group.
  expect(projectGroups(projects.slice(0, 5), false).map((group) => group.label)).toEqual(['showcase', 'productions', 'studio-qa']);
});

it('names a folder by its parent on either platform', () => {
  expect(parentFolder('D:\\xiaogu-series\\xiaogu-01')).toEqual({ parent: 'D:\\xiaogu-series', label: 'xiaogu-series' });
  expect(parentFolder('/home/me/films/one/')).toEqual({ parent: '/home/me/films', label: 'films' });
  expect(parentFolder(undefined)).toEqual({ parent: '', label: '' });
});
