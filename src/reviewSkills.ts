// These are names for the selected CLI to resolve, never paths or shell arguments.
export function skillNames(value: string) {
  const names = [...new Set(value.split(/[\s,，]+/).filter(Boolean))]
  if (value.length > 480 || names.some((name) => !/^[$@]?[\p{L}\p{N}_][\p{L}\p{N}_.:@-]*$/u.test(name)))
    throw Error('请填写 Skill 名称，多个名称用逗号分隔。无需填写文件路径。')
  return names.join(', ')
}

export function skillPrompt(names?: string) {
  return names
    ? [
        '请自行查找并使用以下 Skill，按需读取其中的规范和参考资料。找不到时继续当前任务，勿声称已使用缺失的 Skill。' +
          JSON.stringify(skillNames(names)),
      ]
    : []
}
