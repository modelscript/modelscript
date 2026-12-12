// SPDX-License-Identifier: AGPL-3.0-or-later

export interface BlogAuthor {
  id: string;
  name: string;
  nameAr?: string;
  role: string;
  roleAr?: string;
  avatar?: string;
  handle?: string;
  twitter?: string;
  linkedin?: string;
  msnet?: string;
  modelscript?: string;
}

export const AUTHORS: Record<string, BlogAuthor> = {
  omar: {
    id: "omar",
    name: "Mohamad Omar Nachawati",
    nameAr: "محمد عمر نشواتي",
    role: "Founder, ModelScript",
    roleAr: "المؤسس، مودل سكريبت",
    avatar: "/blog/authors/omar.jpg",
    twitter: "https://x.com/realNachawati",
    linkedin: "https://www.linkedin.com/in/nachawati",
  },
  modelscript: {
    id: "modelscript",
    name: "ModelScript Team",
    nameAr: "فريق مودل سكريبت",
    role: "Engineering",
    roleAr: "الهندسة",
    handle: "@modelscript",
    msnet: "https://modelscript.net/@modelscript",
    twitter: "https://x.com/realNachawati",
    linkedin: "https://www.linkedin.com/in/nachawati",
  },
};

export function resolveAuthor(authorKey?: string): BlogAuthor {
  if (!authorKey) return AUTHORS.modelscript!;
  const found = AUTHORS[authorKey.toLowerCase()];
  if (found) return found;
  return {
    id: authorKey,
    name: authorKey,
    role: "Contributor",
  };
}
