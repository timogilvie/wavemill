#!/usr/bin/env -S npx tsx
import { runTool } from '../shared/lib/tool-runner.ts';
import { getBacklog, getProjects } from '../shared/lib/linear.ts';
import { prompt } from '../shared/lib/cli-prompt.ts';
import { errorMessage } from '../shared/lib/error-utils.ts';

async function selectProject(): Promise<string | null> {
  try {
    console.log('Fetching available projects...\n');
    const projects = await getProjects();

    if (projects.length === 0) {
      console.log('No projects found.');
      return null;
    }

    console.log('Available projects:');
    projects.forEach((project, index) => {
      console.log(`${index + 1}. ${project.name}${project.description ? ` - ${project.description}` : ''}`);
    });

    const selection = await prompt('\nSelect a project by number: ');
    const index = parseInt(selection) - 1;

    if (index >= 0 && index < projects.length) {
      return projects[index].name;
    } else {
      console.log('Invalid selection.');
      return null;
    }
  } catch (error) {
    const message = errorMessage(error);
    console.error('Error in selectProject:', message);
    return null;
  }
}

async function displayBacklog(projectName: string | null): Promise<void> {
  try {
    const backlog = await getBacklog(projectName);
    const { isLaunchableIssue } = await import('../shared/lib/workflow-classifier.ts');
    const issues = backlog.filter(issue =>
      isLaunchableIssue({ title: issue.title, labels: issue.labels.nodes, children: issue.children }),
    );

    if (issues.length === 0) {
      console.log(`No issues found${projectName ? ` for project "${projectName}"` : ''}.`);
      return;
    }

    console.log(`\nBacklog State Items${projectName ? ` for "${projectName}"` : ''} (only showing items in "Backlog" state):`);
    issues.forEach((issue, index) => {
      console.log(`\n${index + 1}. ---`);
      console.log(`Title: ${issue.title}`);
      console.log(`Project: ${issue.project?.name || 'Unknown'}`);
      console.log(`State: ${issue.state?.name || 'Unknown'}`);
      console.log(`Description: ${issue.description || 'No description'}`);
      console.log('Labels:', issue.labels.nodes.map((label) => label.name).join(', ') || 'None');
    });
  } catch (error) {
    console.error('Error fetching backlog:', error);
  }
}

runTool({
  name: 'get-backlog',
  description: 'Fetch and display Linear backlog (interactive or by project name)',
  options: {
  },
  positional: {
    name: 'project',
    description: 'Project name (optional, interactive if not provided)',
  },
  examples: [
    'npx tsx tools/get-backlog.ts',
    'npx tsx tools/get-backlog.ts "My Project"',
  ],
  async run({ positional }) {
    const projectName = positional[0];

    if (projectName) {
      console.log(`Fetching backlog for project: ${projectName}`);
      await displayBacklog(projectName);
    } else {
      const selectedProject = await selectProject();
      if (selectedProject) {
        await displayBacklog(selectedProject);
      }
    }
  },
});
